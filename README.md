# FX Trader

A simple, fully-functional **simulated** forex trading platform built with Node.js, Express, SQLite, and vanilla JS.

> Important: this is a **paper-trading simulator**. It does not connect to any
> real broker, does not execute real trades, and does not handle real money.

## Features

- Email + password signup / login (JWT).
- $10,000 demo account per user, persisted in SQLite.
- Seven major currency pairs: EUR/USD, GBP/USD, AUD/USD, NZD/USD, USD/JPY, USD/CHF, USD/CAD.
- Live price ticks streamed over WebSocket (1 Hz random walk seeded from ECB rates via `frankfurter.app` when reachable, otherwise a hardcoded snapshot).
- 100:1 leverage with margin checks; trades that exceed free margin are rejected.
- Buy / Sell orders, open positions with live unrealized P/L, and trade history.
- Margin-call: positions are force-closed when equity drops below 50% of used margin.
- Live equity / floating P/L in the top bar.

## Running locally

```bash
npm install
npm start
# → http://localhost:3000
```

Optional environment variables:

- `PORT` (default `3000`)
- `JWT_SECRET` (default `dev-secret-change-me` — change for any non-local use)
- `DB_PATH` (default `./data.db`)

## API

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/auth/signup` | – | `{ email, password }` → `{ token, user }` |
| POST | `/api/auth/login`  | – | `{ email, password }` → `{ token, user }` |
| GET  | `/api/me`          | yes | account snapshot (balance, equity, floating P/L, used / free margin) |
| GET  | `/api/prices`      | – | current bid/ask/mid for all pairs |
| POST | `/api/orders`      | yes | `{ pair, side, units }` → opens a market order |
| POST | `/api/orders/:id/close` | yes | closes an open order |
| GET  | `/api/orders/open` | yes | list of open orders (with current price + unrealized P/L) |
| GET  | `/api/orders/history` | yes | last 100 closed orders |

WebSocket: `ws://<host>/ws` — receives `{"type":"prices","prices":[...]}` every second.

## Stack

- Backend: `express`, `better-sqlite3`, `ws`, `jsonwebtoken`, `bcryptjs`
- Frontend: single-page vanilla HTML/CSS/JS + Chart.js via CDN
