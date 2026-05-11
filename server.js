'use strict';

const path = require('path');
const http = require('http');
const fs = require('fs');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const STARTING_BALANCE = 10000;
const LEVERAGE = 100;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    balance REAL NOT NULL DEFAULT ${STARTING_BALANCE},
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    pair TEXT NOT NULL,
    side TEXT NOT NULL,
    units REAL NOT NULL,
    open_price REAL NOT NULL,
    close_price REAL,
    margin REAL NOT NULL,
    pnl REAL,
    status TEXT NOT NULL DEFAULT 'open',
    opened_at TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
`);

// ---------------------------------------------------------------------------
// Forex pairs & price feed
// ---------------------------------------------------------------------------
// Seven majors. Volatility is in pips per second (1 pip = 0.0001 for most,
// 0.01 for JPY pairs).
const PAIRS = [
  { symbol: 'EUR/USD', seed: 1.085,   pipSize: 0.0001, vol: 0.6 },
  { symbol: 'GBP/USD', seed: 1.265,   pipSize: 0.0001, vol: 0.8 },
  { symbol: 'AUD/USD', seed: 0.658,   pipSize: 0.0001, vol: 0.5 },
  { symbol: 'NZD/USD', seed: 0.605,   pipSize: 0.0001, vol: 0.5 },
  { symbol: 'USD/JPY', seed: 155.20,  pipSize: 0.01,   vol: 0.9 },
  { symbol: 'USD/CHF', seed: 0.905,   pipSize: 0.0001, vol: 0.5 },
  { symbol: 'USD/CAD', seed: 1.365,   pipSize: 0.0001, vol: 0.5 },
];

const prices = {};
for (const p of PAIRS) {
  prices[p.symbol] = { bid: p.seed, ask: p.seed, mid: p.seed, ts: Date.now() };
}

// Try to refresh seeds from frankfurter.app once on startup. If it fails (e.g.
// no internet in the env), the platform still runs with the hardcoded seeds.
async function refreshSeeds() {
  try {
    const fetchFn = typeof fetch === 'function' ? fetch : null;
    if (!fetchFn) return;
    const res = await fetchFn('https://api.frankfurter.app/latest?from=USD&to=EUR,GBP,AUD,NZD,JPY,CHF,CAD', { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const data = await res.json();
    const r = data.rates || {};
    const setMid = (sym, mid) => {
      const cur = prices[sym];
      if (!cur || !isFinite(mid)) return;
      cur.mid = mid;
    };
    if (r.EUR) setMid('EUR/USD', 1 / r.EUR);
    if (r.GBP) setMid('GBP/USD', 1 / r.GBP);
    if (r.AUD) setMid('AUD/USD', 1 / r.AUD);
    if (r.NZD) setMid('NZD/USD', 1 / r.NZD);
    if (r.JPY) setMid('USD/JPY', r.JPY);
    if (r.CHF) setMid('USD/CHF', r.CHF);
    if (r.CAD) setMid('USD/CAD', r.CAD);
    for (const p of PAIRS) {
      const m = prices[p.symbol].mid;
      const half = p.pipSize;
      prices[p.symbol].bid = m - half;
      prices[p.symbol].ask = m + half;
    }
    console.log('[price] seeded from frankfurter.app');
  } catch (e) {
    console.log('[price] using fallback seeds:', e.message);
  }
}

// Random-walk tick generator. Produces a fresh mid price every second.
function tick() {
  const now = Date.now();
  for (const p of PAIRS) {
    const state = prices[p.symbol];
    // Gaussian-ish noise via central limit (sum of uniforms).
    let r = 0; for (let i = 0; i < 6; i++) r += Math.random();
    r -= 3; // mean ~0, std ~1
    const delta = r * p.vol * p.pipSize;
    let mid = state.mid + delta;
    // Pull back gently to the seed so prices stay realistic.
    mid += (p.seed - mid) * 0.0005;
    const spread = p.pipSize; // 1-pip spread on each side
    state.mid = mid;
    state.bid = mid - spread;
    state.ask = mid + spread;
    state.ts = now;
  }
  broadcastPrices();
  // Auto-close any positions that have blown through their margin.
  liquidateUnderwaterPositions();
}

function snapshot() {
  return PAIRS.map(p => ({
    symbol: p.symbol,
    bid: round(prices[p.symbol].bid, p.pipSize === 0.01 ? 3 : 5),
    ask: round(prices[p.symbol].ask, p.pipSize === 0.01 ? 3 : 5),
    mid: round(prices[p.symbol].mid, p.pipSize === 0.01 ? 3 : 5),
    pipSize: p.pipSize,
    ts: prices[p.symbol].ts,
  }));
}

function round(n, decimals) {
  const f = Math.pow(10, decimals);
  return Math.round(n * f) / f;
}

// ---------------------------------------------------------------------------
// Trading math
// ---------------------------------------------------------------------------
function pairInfo(symbol) {
  return PAIRS.find(p => p.symbol === symbol);
}

// Convert a quote-currency amount into USD using current mid prices.
function quoteToUsd(symbol, amountQuote) {
  const [base, quote] = symbol.split('/');
  if (quote === 'USD') return amountQuote;
  // Pair is USD/XXX, so 1 USD = mid XXX, thus XXX -> USD divides by mid.
  const usdXxx = prices[`USD/${quote}`];
  if (!usdXxx) return amountQuote;
  return amountQuote / usdXxx.mid;
}

// Notional value of `units` of the base currency, expressed in USD.
function notionalUsd(symbol, units) {
  const [base] = symbol.split('/');
  if (base === 'USD') return units; // USD/XXX pairs: base is USD
  // BASE/USD pair: notional = units * price (USD per BASE)
  return units * prices[symbol].mid;
}

function unrealizedPnl(order) {
  const cur = prices[order.pair];
  if (!cur) return 0;
  const px = order.side === 'BUY' ? cur.bid : cur.ask;
  const direction = order.side === 'BUY' ? 1 : -1;
  const pnlQuote = (px - order.open_price) * order.units * direction;
  return quoteToUsd(order.pair, pnlQuote);
}

function realizedPnl(order, closePrice) {
  const direction = order.side === 'BUY' ? 1 : -1;
  const pnlQuote = (closePrice - order.open_price) * order.units * direction;
  return quoteToUsd(order.pair, pnlQuote);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function signToken(user) {
  return jwt.sign({ uid: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'unauthorized' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'unauthorized' });
  }
}

// ---- Auth ----
app.post('/api/auth/signup', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password || password.length < 6) {
    return res.status(400).json({ error: 'email and password (min 6 chars) required' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) return res.status(409).json({ error: 'email already registered' });
  const hash = await bcrypt.hash(password, 10);
  const info = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(email.toLowerCase(), hash);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const token = signToken(user);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
  if (!user) return res.status(401).json({ error: 'invalid credentials' });
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'invalid credentials' });
  res.json({ token: signToken(user), user: publicUser(user) });
});

function publicUser(u) { return { id: u.id, email: u.email, balance: u.balance }; }

// ---- Account ----
app.get('/api/me', authRequired, (req, res) => {
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const open = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'open'").all(req.user.id);
  let usedMargin = 0; let floating = 0;
  for (const o of open) { usedMargin += o.margin; floating += unrealizedPnl(o); }
  const equity = fresh.balance + floating;
  res.json({
    user: publicUser(fresh),
    balance: fresh.balance,
    usedMargin,
    floatingPnl: floating,
    equity,
    freeMargin: equity - usedMargin,
  });
});

// ---- Market data ----
app.get('/api/prices', (req, res) => res.json({ prices: snapshot() }));

// ---- Trading ----
app.post('/api/orders', authRequired, (req, res) => {
  const { pair, side, units } = req.body || {};
  if (!pairInfo(pair)) return res.status(400).json({ error: 'invalid pair' });
  if (!['BUY', 'SELL'].includes(side)) return res.status(400).json({ error: 'side must be BUY or SELL' });
  const n = Number(units);
  if (!isFinite(n) || n <= 0) return res.status(400).json({ error: 'units must be > 0' });

  const px = side === 'BUY' ? prices[pair].ask : prices[pair].bid;
  const notional = notionalUsd(pair, n);
  const margin = notional / LEVERAGE;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const open = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'open'").all(user.id);
  let usedMargin = 0; let floating = 0;
  for (const o of open) { usedMargin += o.margin; floating += unrealizedPnl(o); }
  const equity = user.balance + floating;
  const freeMargin = equity - usedMargin;
  if (margin > freeMargin) {
    return res.status(400).json({ error: `insufficient margin: need $${margin.toFixed(2)}, have $${freeMargin.toFixed(2)} free` });
  }

  const info = db.prepare(`INSERT INTO orders (user_id, pair, side, units, open_price, margin)
                           VALUES (?, ?, ?, ?, ?, ?)`)
    .run(user.id, pair, side, n, px, margin);
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(info.lastInsertRowid);
  res.json({ order: hydrateOrder(order) });
});

app.post('/api/orders/:id/close', authRequired, (req, res) => {
  const id = Number(req.params.id);
  const order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (!order) return res.status(404).json({ error: 'order not found' });
  if (order.status !== 'open') return res.status(400).json({ error: 'order already closed' });
  const cur = prices[order.pair];
  const closePx = order.side === 'BUY' ? cur.bid : cur.ask;
  const pnl = realizedPnl(order, closePx);
  const tx = db.transaction(() => {
    db.prepare(`UPDATE orders SET status = 'closed', close_price = ?, pnl = ?, closed_at = datetime('now') WHERE id = ?`)
      .run(closePx, pnl, id);
    db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(pnl, req.user.id);
  });
  tx();
  const closed = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  res.json({ order: hydrateOrder(closed) });
});

app.get('/api/orders/open', authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'open' ORDER BY id DESC").all(req.user.id);
  res.json({ orders: rows.map(hydrateOrder) });
});

app.get('/api/orders/history', authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'closed' ORDER BY id DESC LIMIT 100").all(req.user.id);
  res.json({ orders: rows.map(hydrateOrder) });
});

function hydrateOrder(o) {
  const out = { ...o };
  if (o.status === 'open') {
    const cur = prices[o.pair];
    out.current_price = cur ? (o.side === 'BUY' ? cur.bid : cur.ask) : null;
    out.unrealized_pnl = unrealizedPnl(o);
  }
  return out;
}

// Margin-call: when equity drops below half of used margin, force-close worst
// position. Keeps the simulator honest.
function liquidateUnderwaterPositions() {
  const users = db.prepare(`SELECT DISTINCT user_id FROM orders WHERE status = 'open'`).all();
  for (const { user_id } of users) {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(user_id);
    let open = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'open'").all(user_id);
    while (open.length) {
      let usedMargin = 0; let floating = 0;
      for (const o of open) { usedMargin += o.margin; floating += unrealizedPnl(o); }
      const equity = u.balance + floating;
      if (equity >= usedMargin * 0.5) break;
      open.sort((a, b) => unrealizedPnl(a) - unrealizedPnl(b));
      const victim = open[0];
      const cur = prices[victim.pair];
      const closePx = victim.side === 'BUY' ? cur.bid : cur.ask;
      const pnl = realizedPnl(victim, closePx);
      db.transaction(() => {
        db.prepare(`UPDATE orders SET status='closed', close_price=?, pnl=?, closed_at=datetime('now') WHERE id = ?`).run(closePx, pnl, victim.id);
        db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(pnl, user_id);
      })();
      open = open.filter(o => o.id !== victim.id);
    }
  }
}

// ---------------------------------------------------------------------------
// WebSocket: stream prices to all connected clients
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastPrices() {
  const msg = JSON.stringify({ type: 'prices', prices: snapshot() });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'prices', prices: snapshot() }));
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
refreshSeeds().finally(() => {
  setInterval(tick, 1000);
});

server.listen(PORT, () => {
  console.log(`fx-trader listening on http://localhost:${PORT}`);
});
