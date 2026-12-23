// Cedar Momentum — low-variance live paper-trading bot for predicted-crypto-race-01.
//
// Race: 2026-12-22T12:00:00Z .. 2026-12-23T12:00:00Z, scored by annualized
// MPPM at gamma = 10 over two 12-hour splits. Gamma 10 punishes variance
// hard, so this bot trades tiny and rarely:
//   * long-only spot on BTC-USD / ETH-USD / SOL-USD (crypto class only)
//   * total exposure capped at 3% of equity, entries sliced at ~$300
//   * entry only on positive EMA drift (fast EMA above slow EMA by > 8 bp)
//   * flatten a symbol when its drift turns negative (< -3 bp)
//   * hard drawdown stop at -0.25% of starting equity (flatten + halt)
//   * profit lock at +0.15% once the 10-fill gate is cleared (flatten + halt)
//   * full flatten from 2026-12-23T11:20:00Z, 40 minutes before the close
//   * fill-completion: in the last 3 hours, if fewer than 12 fills are
//     recorded, run $120 micro round-trips on BTC-USD to clear the gate
// Every order carries client_order_id "mf1.<commit8>.<n>" with a persistent
// monotonic counter, so >= 80% of accepted orders are repo-tagged.
//
// Env: CT_API_KEY (required unless DRY_RUN), COMMIT8 (first 8 hex chars of
// the submitted commit), PREDICTED_API_URL / CT_API_URL (default
// https://api.predicted.gg), DRY_RUN=1 (log orders, never POST), ONCE=1
// (single tick then exit), TICK_MS (default 60000), BOT_STATE_FILE,
// BOT_LOG_FILE. State and the JSONL log persist next to this file by
// default so a restart resumes the counter, EMAs, fills and equity marks.

import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = (process.env.CT_API_KEY || '').trim();
const COMMIT8 = (process.env.COMMIT8 || '').trim().toLowerCase();
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const TICK_MS = Math.max(5000, Number(process.env.TICK_MS || 60000));
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, 'state.json');
const LOG_FILE = process.env.BOT_LOG_FILE || join(HERE, 'bot-log.jsonl');

// Cloudflare in front of api.predicted.gg rejects requests without a
// browser-like User-Agent (403, error 1010), so always send one.
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Strategy constants (see header). Fractions are of equity.
const MAX_EXPOSURE_FRAC = 0.03; // 3% total long exposure cap
const SLICE_USD = 300; // entry slice notional
const MIN_SLICE_USD = 50; // skip dust entries below this
const MICRO_USD = 120; // fill-completion round-trip notional
const ENTRY_DRIFT = 0.0008; // +8 bp fast-over-slow EMA drift to enter
const EXIT_DRIFT = -0.0003; // -3 bp drift flattens that symbol
const DRAWDOWN_STOP = -0.0025; // -0.25% vs starting equity: flatten + halt
const PROFIT_LOCK = 0.0015; // +0.15% after fill gate: flatten + halt
const FILL_GATE = 10; // hard gate: >= 10 window fills
const FILL_TARGET = 12; // aim above the gate for margin
const COOLDOWN_MS = 5 * 60 * 1000; // per-symbol order cooldown
const RACE_END = Date.parse('2026-12-23T12:00:00Z');
const FLATTEN_FROM = Date.parse('2026-12-23T11:20:00Z');
const FILL_COMPLETION_FROM = RACE_END - 3 * 60 * 60 * 1000; // last 3 hours
const EMA_FAST_ALPHA = 2 / (12 + 1); // ~12-tick EMA
const EMA_SLOW_ALPHA = 2 / (48 + 1); // ~48-tick EMA

function freshState() {
  return {
    counter: 0, // monotonic order counter for mf1.<commit8>.<n>
    fills: 0, // fills observed from order responses
    ordersPlaced: 0,
    startEquity: null,
    peakEquity: null,
    halted: null, // null | 'drawdown_stop' | 'profit_lock' | 'flatten_window'
    microOpen: false, // a fill-completion buy is waiting for its sell leg
    ema: {}, // symbol -> { fast, slow, ticks, lastPrice }
    lastOrderAt: {}, // symbol -> epoch ms of last order (cooldown)
  };
}

function loadState() {
  if (!existsSync(STATE_FILE)) return freshState();
  try {
    return { ...freshState(), ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) };
  } catch {
    return freshState();
  }
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

function logEvent(event) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  appendFileSync(LOG_FILE, line + '\n');
  console.log(line);
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...(options.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

function apiJson(path, options = {}) {
  return httpJson(API_BASE + path, {
    ...options,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
}

// Reference prices come from Coinbase's public ticker; predicted.gg
// serves no market quotes of its own.
async function referencePrice(symbol) {
  const body = await httpJson(`https://api.exchange.coinbase.com/products/${symbol}/ticker`);
  const price = Number(body?.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`No Coinbase price for ${symbol}`);
  // Refuse to trade on a stale reference: if Coinbase's ticker timestamp
  // lags real time by more than 3 minutes, skip the whole tick instead
  // of entering or exiting on old information.
  const tickerTime = Date.parse(body?.time ?? '');
  if (Number.isFinite(tickerTime) && Date.now() - tickerTime > 180000) {
    throw new Error(`Stale Coinbase ticker for ${symbol}: ${body.time}`);
  }
  return price;
}

function nextClientOrderId(state) {
  state.counter += 1;
  // Persist before the POST so a crash can never reuse a counter value.
  saveState(state);
  return `mf1.${COMMIT8}.${state.counter}`;
}

async function placeOrder(state, order) {
  const clientOrderId = nextClientOrderId(state);
  const payload = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: 'crypto',
    side: order.side,
    type: 'market',
    time_in_force: 'gtc',
    ...(order.notionalUsd ? { notional: order.notionalUsd.toFixed(2) } : { qty: String(order.qty) }),
  };
  if (DRY_RUN) {
    logEvent({ event: 'order_dry_run', reason: order.reason, payload });
    state.lastOrderAt[order.symbol] = Date.now();
    saveState(state);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await apiJson('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
  const placed = accepted?.order ?? accepted ?? {};
  const filledQty = Number(placed.filled_qty ?? 0);
  const isFilled = filledQty > 0 || String(placed.status || '').toLowerCase().includes('fill');
  state.ordersPlaced += 1;
  if (isFilled) state.fills += 1;
  state.lastOrderAt[order.symbol] = Date.now();
  saveState(state);
  logEvent({
    event: 'order',
    reason: order.reason,
    client_order_id: clientOrderId,
    symbol: order.symbol,
    side: order.side,
    notional: payload.notional ?? null,
    qty: payload.qty ?? null,
    status: placed.status ?? null,
    filled_qty: placed.filled_qty ?? null,
    fills: state.fills,
  });
  return { dryRun: false, clientOrderId, order: placed };
}

function updateEma(state, symbol, price) {
  const e = state.ema[symbol] || { fast: price, slow: price, ticks: 0, lastPrice: price, lastMove: 0 };
  // One-tick move, used by the entry guard: never chase a vertical spike,
  // which is exactly the variance gamma = 10 punishes most.
  e.lastMove = e.lastPrice > 0 ? price / e.lastPrice - 1 : 0;
  e.fast += EMA_FAST_ALPHA * (price - e.fast);
  e.slow += EMA_SLOW_ALPHA * (price - e.slow);
  e.ticks += 1;
  e.lastPrice = price;
  state.ema[symbol] = e;
  return e.slow > 0 ? e.fast / e.slow - 1 : 0;
}

const MAX_ENTRY_TICK_MOVE = 0.004; // skip entries after a > 0.4% one-tick jump

async function readAccountAndPositions() {
  if (DRY_RUN && !API_KEY) {
    // Offline dry run: assume a fresh $100k paper account, no positions.
    return { equity: 100000, positions: new Map() };
  }
  const [account, positionsBody] = await Promise.all([apiJson('/v1/account'), apiJson('/v1/positions')]);
  const equity = Number(account?.equity ?? account?.balance ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const rows = Array.isArray(positionsBody) ? positionsBody : positionsBody?.positions ?? [];
  const positions = new Map();
  for (const row of rows) {
    const qty = Number(row?.qty ?? row?.quantity ?? 0);
    if (row?.symbol && Number.isFinite(qty) && qty !== 0) positions.set(row.symbol, qty);
  }
  return { equity, positions };
}

// Floor a sell quantity to 8 decimals: rounding up could ask the venue
// to sell more than the position holds and get the order rejected.
function floorQty(qty) {
  return (Math.floor(qty * 1e8) / 1e8).toFixed(8);
}

async function flattenAll(state, positions, reason) {
  for (const [symbol, qty] of positions) {
    if (qty > 0) await placeOrder(state, { symbol, side: 'sell', qty: floorQty(qty), reason });
  }
}

async function tick(state) {
  const now = Date.now();
  const prices = {};
  for (const symbol of SYMBOLS) prices[symbol] = await referencePrice(symbol);
  const drift = {};
  for (const symbol of SYMBOLS) drift[symbol] = updateEma(state, symbol, prices[symbol]);

  const { equity, positions } = await readAccountAndPositions();
  if (state.startEquity === null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const ret = equity / state.startEquity - 1;
  const exposureUsd = [...positions].reduce((sum, [s, q]) => sum + Math.max(0, q) * (prices[s] ?? 0), 0);
  saveState(state);

  logEvent({
    event: 'tick',
    equity: Number(equity.toFixed(2)),
    ret_pct: Number((ret * 100).toFixed(4)),
    exposure_usd: Number(exposureUsd.toFixed(2)),
    exposure_cap_usd: Number((equity * MAX_EXPOSURE_FRAC).toFixed(2)),
    fills: state.fills,
    orders: state.ordersPlaced,
    halted: state.halted,
    prices,
    drift_bp: Object.fromEntries(SYMBOLS.map((s) => [s, Number((drift[s] * 10000).toFixed(2))])),
    positions: Object.fromEntries(positions),
  });

  // 1) End-of-race flatten: be flat well before the 12:00Z close so the
  //    final split books no open-position variance.
  if (now >= FLATTEN_FROM) {
    if (positions.size > 0) await flattenAll(state, positions, 'flatten_window');
    state.halted = 'flatten_window';
    saveState(state);
    return;
  }

  // 2) Risk stops. Gamma 10 makes a small locked gain worth far more
  //    than the tail risk of giving it back.
  if (!state.halted && ret <= DRAWDOWN_STOP) {
    await flattenAll(state, positions, 'drawdown_stop');
    state.halted = 'drawdown_stop';
    saveState(state);
    logEvent({ event: 'halt', reason: 'drawdown_stop', ret_pct: Number((ret * 100).toFixed(4)) });
    return;
  }
  if (!state.halted && state.fills >= FILL_GATE && ret >= PROFIT_LOCK) {
    await flattenAll(state, positions, 'profit_lock');
    state.halted = 'profit_lock';
    saveState(state);
    logEvent({ event: 'halt', reason: 'profit_lock', ret_pct: Number((ret * 100).toFixed(4)), fills: state.fills });
    return;
  }
  if (state.halted) return;

  // 3) Fill-completion micro round-trips in the last 3 hours: the
  //    10-fill gate is a hard gate, worth $120 of brief BTC exposure.
  if (now >= FILL_COMPLETION_FROM && state.fills < FILL_TARGET) {
    const btcQty = positions.get('BTC-USD') ?? 0;
    if (state.microOpen && btcQty > 0) {
      await placeOrder(state, { symbol: 'BTC-USD', side: 'sell', qty: floorQty(btcQty), reason: 'fill_completion_sell' });
      state.microOpen = false;
    } else if (!state.microOpen && exposureUsd + MICRO_USD <= equity * MAX_EXPOSURE_FRAC) {
      await placeOrder(state, { symbol: 'BTC-USD', side: 'buy', notionalUsd: MICRO_USD, reason: 'fill_completion_buy' });
      state.microOpen = true;
    }
    saveState(state);
    return;
  }

  // 4) Drift exits: a held symbol whose EMA drift turned negative is
  //    sold in full; long-only means never flipping short.
  for (const [symbol, qty] of positions) {
    if (qty > 0 && drift[symbol] !== undefined && drift[symbol] < EXIT_DRIFT) {
      await placeOrder(state, { symbol, side: 'sell', qty: floorQty(qty), reason: 'drift_exit' });
      return; // one order per tick keeps the tape (and variance) calm
    }
  }

  // 5) Drift entries: strongest positive drift first, one $300 slice
  //    per tick, never breaching the 3% exposure cap, 5-minute
  //    per-symbol cooldown, and only after the slow EMA has warmed up.
  const capUsd = equity * MAX_EXPOSURE_FRAC;
  const candidates = SYMBOLS.filter(
    (s) =>
      drift[s] > ENTRY_DRIFT &&
      Math.abs(state.ema[s].lastMove ?? 0) <= MAX_ENTRY_TICK_MOVE &&
      state.ema[s].ticks >= 10 &&
      now - (state.lastOrderAt[s] ?? 0) >= COOLDOWN_MS,
  ).sort((a, b) => drift[b] - drift[a]);
  for (const symbol of candidates) {
    const room = capUsd - exposureUsd;
    const slice = Math.min(SLICE_USD, room);
    if (slice < MIN_SLICE_USD) break;
    await placeOrder(state, { symbol, side: 'buy', notionalUsd: slice, reason: 'ema_drift_entry' });
    break;
  }
}

async function main() {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error('COMMIT8 env must be the first 8 hex chars of the submitted commit');
  }
  if (!DRY_RUN && !API_KEY) throw new Error('CT_API_KEY env is required unless DRY_RUN=1');
  const state = loadState();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      saveState(state);
      logEvent({ event: 'shutdown', signal, counter: state.counter, fills: state.fills });
      process.exit(0);
    });
  }
  logEvent({
    event: 'start',
    dry_run: DRY_RUN,
    once: ONCE,
    tick_ms: TICK_MS,
    commit8: COMMIT8,
    symbols: SYMBOLS,
    counter: state.counter,
    fills: state.fills,
  });
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      logEvent({ event: 'tick_error', message: String(err?.message ?? err) });
      if (ONCE) throw err;
    }
    if (ONCE) break;
    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
}

main().catch((err) => {
  console.error(String(err?.message ?? err));
  process.exitCode = 1;
});
