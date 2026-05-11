'use strict';

// ---------- State ----------
const state = {
  token: localStorage.getItem('fx_token') || null,
  user: null,
  prices: {},
  activePair: 'EUR/USD',
  pipSize: {},
  priceHistory: {},
  pollTimer: null,
};

const MAX_HISTORY = 120;

// ---------- API helpers ----------
async function api(path, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

// ---------- Auth view ----------
const tabs = document.querySelectorAll('.tab');
const authForm = document.getElementById('auth-form');
const authError = document.getElementById('auth-error');
const authSubmit = document.getElementById('auth-submit');
let authMode = 'login';

tabs.forEach(t => t.addEventListener('click', () => {
  authMode = t.dataset.tab;
  tabs.forEach(o => o.classList.toggle('active', o === t));
  authSubmit.textContent = authMode === 'login' ? 'Log in' : 'Create account';
  authError.textContent = '';
}));

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.textContent = '';
  const data = Object.fromEntries(new FormData(authForm).entries());
  try {
    const r = await api(`/api/auth/${authMode === 'login' ? 'login' : 'signup'}`, {
      method: 'POST', body: JSON.stringify(data),
    });
    state.token = r.token;
    state.user = r.user;
    localStorage.setItem('fx_token', r.token);
    enterApp();
  } catch (err) {
    authError.textContent = err.message;
  }
});

document.getElementById('logout-btn').addEventListener('click', () => {
  state.token = null; state.user = null;
  localStorage.removeItem('fx_token');
  if (state.ws) try { state.ws.close(); } catch {}
  if (state.pollTimer) clearInterval(state.pollTimer);
  document.getElementById('app-view').classList.add('hidden');
  document.getElementById('auth-view').classList.remove('hidden');
});

// ---------- App boot ----------
async function tryAutoLogin() {
  if (!state.token) return false;
  try {
    const r = await api('/api/me');
    state.user = r.user;
    enterApp(r);
    return true;
  } catch {
    localStorage.removeItem('fx_token'); state.token = null; return false;
  }
}

async function enterApp(meData = null) {
  document.getElementById('auth-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');
  document.getElementById('acct-email').textContent = state.user.email;
  if (meData) updateAccount(meData);
  await refreshAccount();
  await refreshOrders();
  setupChart();
  connectWs();
  state.pollTimer = setInterval(async () => {
    try { await refreshAccount(); await refreshOrders(); } catch {}
  }, 3000);
}

// ---------- Prices (WebSocket) ----------
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;
  ws.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'prices') handlePrices(msg.prices);
    } catch {}
  };
  ws.onclose = () => { setTimeout(connectWs, 2000); };
}

function handlePrices(list) {
  for (const p of list) {
    const prev = state.prices[p.symbol];
    state.prices[p.symbol] = p;
    state.pipSize[p.symbol] = p.pipSize;
    if (!state.priceHistory[p.symbol]) state.priceHistory[p.symbol] = [];
    const hist = state.priceHistory[p.symbol];
    hist.push({ t: p.ts, v: p.mid });
    if (hist.length > MAX_HISTORY) hist.shift();
    if (prev) p._dir = p.mid > prev.mid ? 'up' : p.mid < prev.mid ? 'down' : (prev._dir || 'flat');
    else p._dir = 'flat';
  }
  renderPairList();
  renderTicket();
  renderChart();
  renderOpenTablePrices();
  renderAccountFloating();
}

// ---------- Pair list ----------
const pairsList = document.getElementById('pairs-list');
function renderPairList() {
  const symbols = Object.keys(state.prices);
  if (!symbols.length) { pairsList.innerHTML = ''; return; }
  pairsList.innerHTML = symbols.map(s => {
    const p = state.prices[s];
    return `<li class="pair-row ${p._dir} ${s === state.activePair ? 'active' : ''}" data-symbol="${s}">
      <span class="sym">${s}</span>
      <span class="px">${fmtPrice(s, p.mid)}</span>
    </li>`;
  }).join('');
  pairsList.querySelectorAll('.pair-row').forEach(el => {
    el.addEventListener('click', () => {
      state.activePair = el.dataset.symbol;
      state.priceHistory[state.activePair] = state.priceHistory[state.activePair] || [];
      renderPairList(); renderTicket(); renderChart();
    });
  });
}

// ---------- Chart ----------
let chart;
function setupChart() {
  const ctx = document.getElementById('chart').getContext('2d');
  chart = new Chart(ctx, {
    type: 'line',
    data: { labels: [], datasets: [{
      label: 'Mid', data: [], borderColor: '#4f7cff', backgroundColor: 'rgba(79,124,255,0.15)',
      fill: true, tension: 0.25, pointRadius: 0, borderWidth: 2,
    }]},
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      scales: {
        x: { display: false },
        y: { ticks: { color: '#8b94b8' }, grid: { color: '#232c4d' } },
      },
      plugins: { legend: { display: false } },
    }
  });
}

function renderChart() {
  if (!chart) return;
  const hist = state.priceHistory[state.activePair] || [];
  chart.data.labels = hist.map(h => new Date(h.t).toLocaleTimeString());
  chart.data.datasets[0].data = hist.map(h => h.v);
  chart.update('none');
  const cur = state.prices[state.activePair];
  if (cur) {
    document.getElementById('chart-pair').textContent = state.activePair;
    document.getElementById('chart-price').textContent = fmtPrice(state.activePair, cur.mid);
    const spreadPips = ((cur.ask - cur.bid) / cur.pipSize).toFixed(1);
    document.getElementById('chart-spread').textContent = `Spread ${spreadPips} pip · Bid ${fmtPrice(state.activePair, cur.bid)} · Ask ${fmtPrice(state.activePair, cur.ask)}`;
  }
}

// ---------- Ticket ----------
const unitsInput = document.getElementById('units-input');
const ticketMsg = document.getElementById('ticket-msg');

function renderTicket() {
  const sym = state.activePair;
  const cur = state.prices[sym];
  document.getElementById('ticket-pair').textContent = sym;
  if (!cur) return;
  document.getElementById('quote-sell-px').textContent = fmtPrice(sym, cur.bid);
  document.getElementById('quote-buy-px').textContent = fmtPrice(sym, cur.ask);
  const units = Number(unitsInput.value) || 0;
  const notionalUsd = computeNotionalUsd(sym, units);
  document.getElementById('ticket-notional').textContent = `$${fmtMoney(notionalUsd)}`;
  document.getElementById('ticket-margin').textContent = `$${fmtMoney(notionalUsd / 100)}`;
}

unitsInput.addEventListener('input', renderTicket);

document.getElementById('quote-buy').addEventListener('click', () => submitOrder('BUY'));
document.getElementById('quote-sell').addEventListener('click', () => submitOrder('SELL'));

async function submitOrder(side) {
  const units = Number(unitsInput.value);
  if (!units || units <= 0) {
    ticketMsg.textContent = 'Enter a positive number of units.';
    ticketMsg.className = 'ticket-msg err'; return;
  }
  ticketMsg.textContent = 'Submitting…';
  ticketMsg.className = 'ticket-msg';
  try {
    const r = await api('/api/orders', { method: 'POST', body: JSON.stringify({ pair: state.activePair, side, units }) });
    ticketMsg.textContent = `${side} ${units.toLocaleString()} ${state.activePair} @ ${fmtPrice(state.activePair, r.order.open_price)}`;
    ticketMsg.className = 'ticket-msg ok';
    await refreshAccount(); await refreshOrders();
  } catch (err) {
    ticketMsg.textContent = err.message;
    ticketMsg.className = 'ticket-msg err';
  }
}

// ---------- Orders tables ----------
const openTbody = document.querySelector('#open-table tbody');
const histTbody = document.querySelector('#history-table tbody');
let openOrdersCache = [];

async function refreshOrders() {
  const [a, b] = await Promise.all([api('/api/orders/open'), api('/api/orders/history')]);
  openOrdersCache = a.orders;
  renderOpenTable();
  renderHistoryTable(b.orders);
}

function renderOpenTable() {
  const rows = openOrdersCache;
  document.getElementById('open-empty').style.display = rows.length ? 'none' : '';
  openTbody.innerHTML = rows.map(o => {
    const cur = state.prices[o.pair];
    const curPx = cur ? (o.side === 'BUY' ? cur.bid : cur.ask) : o.open_price;
    const pnl = computePnl(o, curPx);
    return `<tr data-id="${o.id}">
      <td>${o.pair}</td>
      <td class="${o.side === 'BUY' ? 'side-buy' : 'side-sell'}">${o.side}</td>
      <td>${Number(o.units).toLocaleString()}</td>
      <td>${fmtPrice(o.pair, o.open_price)}</td>
      <td>${fmtPrice(o.pair, curPx)}</td>
      <td class="${pnl >= 0 ? 'pnl-pos' : 'pnl-neg'}">${pnl >= 0 ? '+' : ''}${fmtMoney(pnl)}</td>
      <td><button class="close-btn" data-close="${o.id}">Close</button></td>
    </tr>`;
  }).join('');
  openTbody.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeOrder(Number(btn.dataset.close)));
  });
}

function renderOpenTablePrices() {
  if (!openOrdersCache.length) return;
  for (const tr of openTbody.querySelectorAll('tr')) {
    const id = Number(tr.dataset.id);
    const o = openOrdersCache.find(x => x.id === id);
    if (!o) continue;
    const cur = state.prices[o.pair];
    if (!cur) continue;
    const curPx = o.side === 'BUY' ? cur.bid : cur.ask;
    const pnl = computePnl(o, curPx);
    tr.children[4].textContent = fmtPrice(o.pair, curPx);
    const pnlCell = tr.children[5];
    pnlCell.textContent = (pnl >= 0 ? '+' : '') + fmtMoney(pnl);
    pnlCell.className = pnl >= 0 ? 'pnl-pos' : 'pnl-neg';
  }
}

function renderHistoryTable(rows) {
  document.getElementById('history-empty').style.display = rows.length ? 'none' : '';
  histTbody.innerHTML = rows.map(o => `
    <tr>
      <td>${o.pair}</td>
      <td class="${o.side === 'BUY' ? 'side-buy' : 'side-sell'}">${o.side}</td>
      <td>${Number(o.units).toLocaleString()}</td>
      <td>${fmtPrice(o.pair, o.open_price)}</td>
      <td>${fmtPrice(o.pair, o.close_price)}</td>
      <td class="${o.pnl >= 0 ? 'pnl-pos' : 'pnl-neg'}">${o.pnl >= 0 ? '+' : ''}${fmtMoney(o.pnl)}</td>
      <td>${o.closed_at || ''}</td>
    </tr>`).join('');
}

async function closeOrder(id) {
  try { await api(`/api/orders/${id}/close`, { method: 'POST' }); await refreshAccount(); await refreshOrders(); }
  catch (err) { alert(err.message); }
}

// ---------- Account header ----------
async function refreshAccount() {
  const r = await api('/api/me');
  state.user = r.user;
  document.getElementById('acct-email').textContent = r.user.email;
  updateAccount(r);
}

function updateAccount(r) {
  document.getElementById('acct-balance').textContent = `$${fmtMoney(r.balance)}`;
  document.getElementById('acct-equity').textContent = `$${fmtMoney(r.equity)}`;
  const f = document.getElementById('acct-floating');
  f.textContent = (r.floatingPnl >= 0 ? '+' : '') + '$' + fmtMoney(r.floatingPnl);
  f.style.color = r.floatingPnl >= 0 ? 'var(--up)' : 'var(--down)';
  document.getElementById('acct-free').textContent = `$${fmtMoney(r.freeMargin)}`;
}

// Recompute floating PnL from cached open orders + live prices (cheap).
function renderAccountFloating() {
  if (!openOrdersCache.length || !state.user) return;
  let floating = 0; let usedMargin = 0;
  for (const o of openOrdersCache) {
    const cur = state.prices[o.pair]; if (!cur) continue;
    const curPx = o.side === 'BUY' ? cur.bid : cur.ask;
    floating += computePnl(o, curPx);
    usedMargin += Number(o.margin) || 0;
  }
  const balance = Number(state.user.balance) || 0;
  const equity = balance + floating;
  const f = document.getElementById('acct-floating');
  f.textContent = (floating >= 0 ? '+' : '') + '$' + fmtMoney(floating);
  f.style.color = floating >= 0 ? 'var(--up)' : 'var(--down)';
  document.getElementById('acct-equity').textContent = `$${fmtMoney(equity)}`;
  document.getElementById('acct-free').textContent = `$${fmtMoney(equity - usedMargin)}`;
}

// ---------- Math helpers (must match server) ----------
function computeNotionalUsd(symbol, units) {
  const [base] = symbol.split('/');
  const cur = state.prices[symbol]; if (!cur) return 0;
  return base === 'USD' ? units : units * cur.mid;
}

function quoteToUsd(symbol, amountQuote) {
  const [, quote] = symbol.split('/');
  if (quote === 'USD') return amountQuote;
  const usdXxx = state.prices[`USD/${quote}`];
  if (!usdXxx) return amountQuote;
  return amountQuote / usdXxx.mid;
}

function computePnl(o, curPx) {
  const dir = o.side === 'BUY' ? 1 : -1;
  return quoteToUsd(o.pair, (curPx - o.open_price) * o.units * dir);
}

function fmtPrice(symbol, n) {
  const pip = state.pipSize[symbol] || (symbol.includes('JPY') ? 0.01 : 0.0001);
  const decimals = pip === 0.01 ? 3 : 5;
  return Number(n).toFixed(decimals);
}
function fmtMoney(n) {
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------- Go ----------
tryAutoLogin();
