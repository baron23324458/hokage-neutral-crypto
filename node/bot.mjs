// Hokage Neutral Crypto — live crypto perpetuals bot for predicted-crypto-week-02.
//
// Race design (7 days, scored by annualized MPPM gamma=10 over UTC day splits,
// paid places only for MPPM > 0, in a field of thousands):
//   * A steady low-gross book almost never reaches the paid tail, so sizing is
//     tournament-aware but bounded: market-neutral long/short, gross ~1.8x
//     equity, long the 2 strongest and short the 2 weakest of the 9 perp
//     contracts predicted.gg lists.
//   * Score = 96h volatility-normalized momentum + 0.3 * 24h momentum, with a
//     small funding tilt (prefer longs that pay little funding and shorts that
//     collect it). Inverse-volatility weights inside each side, per-name cap
//     55% of equity.
//   * Rebalance once per UTC day (first tick of the day) with a 4%-of-equity
//     no-trade band, so turnover and the ~4.5bp/side venue fee stay contained.
//   * Daily bracket, checked every tick: bank the day (flatten, sit out until
//     the next UTC day) at +3% day return, and stop the day at -2.5%. MPPM
//     over day splits rewards banked green days and bounded red days far more
//     than it rewards giving a green day back intraday.
//   * Week lock: flatten for the rest of the race at +10% cumulative (a banked
//     week beats a round trip), floor at -8% (no ruin, no liquidation tail),
//     and flatten 30 minutes before the deadline.
//   * Orders are split into chunks of at most 22% of equity (the venue caps a
//     single opening/adding order at 25%) and every race order is tagged
//     client_order_id "mf1.<commit8>.<n>" with a persisted sequence counter.
//
// Prices/history/funding come from Hyperliquid's public API (predicted.gg
// serves no market quotes). Orders go to https://api.predicted.gg.
// No secrets are committed; CT_API_KEY is read from the environment only.
//
// Env: CT_API_KEY (required unless DRY_RUN=1), RACE_COMMIT8 (required),
// PREDICTED_API_URL/CT_API_URL, GROSS_EXPOSURE (default 1.8), RACE_END_ISO,
// BOT_STATE_FILE, ONCE=1 for a single tick (the cron mode), DRY_RUN=1.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'NEAR', 'ZEC', 'AAVE']; // DOGE delisted close-only on venue 2027-01-01
const QTY_STEP = { BTC: 0.00001, ETH: 0.0001, SOL: 0.01, HYPE: 0.01, XRP: 1, NEAR: 0.1, ZEC: 0.01, AAVE: 0.01, DOGE: 1 };
// Final-push lottery parameters (Baron decision 2027-01-01, option B):
// after week-locking +10.30% at rank ~67, the top-10 threshold (MPPM 26.4,
// return ~+90%) is unreachable with the diversified book, so the remaining
// race is one concentrated strongest-vs-weakest pair at gross ~7x, target
// cumulative +90%, hard floor cumulative 0% (flatten and lock). Daily
// brackets are disabled so a single day cannot bank/stop the lottery early.
const TOP_K = 1;
const PER_NAME_CAP = 4;
const MIN_TRADE_FRAC = 0.04;
const MAX_ORDER_FRAC = 0.22;
const DAY_TAKE_PROFIT = 10;
const DAY_STOP = -10;
const WEEK_LOCK = 0.90;
const WEEK_FLOOR = 0;

const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const grossTarget = Math.min(8, Math.max(0.2, Number(process.env.GROSS_EXPOSURE || '4.8')));
const raceEnd = Date.parse(process.env.RACE_END_ISO || '2027-01-04T21:54:00Z');
const dryRun = process.env.DRY_RUN === '1';
const stateFile = process.env.BOT_STATE_FILE || new URL('../bot-state.json', import.meta.url).pathname;
if (!apiKey && !dryRun) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const utcDay = () => new Date().toISOString().slice(0, 10);

function loadState() {
  if (existsSync(stateFile)) {
    try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), day: null, dayStartEquity: null, lockedDay: null, lastRebalanceDay: null, weekLocked: false };
}
const state = loadState();
function saveState() {
  if (!dryRun) writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

async function api(path, init = {}) {
  const res = await fetch(baseUrl + path, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hyperliquid(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

/** Hourly closes (8 days), live mid and hourly funding per coin. */
async function marketData() {
  const end = Date.now();
  const start = end - 8 * 24 * 3600 * 1000;
  const [mids, meta] = await Promise.all([
    hyperliquid({ type: 'allMids' }),
    hyperliquid({ type: 'metaAndAssetCtxs' }).catch(() => null),
  ]);
  const funding = new Map();
  if (meta) {
    meta[0].universe.forEach((u, i) => funding.set(u.name, Number(meta[1][i]?.funding || 0)));
  }
  const out = new Map();
  await Promise.all(COINS.map(async (coin) => {
    const rows = await hyperliquid({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start, endTime: end } });
    const closes = rows.map((r) => Number(r.c)).filter((x) => x > 0);
    const mid = Number(mids[coin]);
    if (closes.length < 100 || !(mid > 0)) return;
    const logRet = [];
    for (let i = 1; i < closes.length; i++) logRet.push(Math.log(closes[i] / closes[i - 1]));
    const recent = logRet.slice(-72);
    const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
    const vol = Math.sqrt(recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length) || 0.01;
    const mom = (h) => Math.log(mid / closes[closes.length - 1 - h]) / (vol * Math.sqrt(h));
    const score = mom(96) + 0.3 * mom(24) - 8000 * (funding.get(coin) || 0);
    out.set(coin, { price: mid, vol, score, funding: funding.get(coin) || 0 });
  }));
  return out;
}

/** Target weights (fraction of equity, signed): long top-K, short bottom-K. */
export function targetWeights(data, gross) {
  const ranked = [...data.entries()].sort((a, b) => a[1].score - b[1].score);
  const weights = new Map(COINS.map((c) => [c, 0]));
  if (ranked.length < 2 * TOP_K) return weights;
  const sides = [
    { names: ranked.slice(-TOP_K).map(([c]) => c), sign: 1 },
    { names: ranked.slice(0, TOP_K).map(([c]) => c), sign: -1 },
  ];
  for (const { names, sign } of sides) {
    const inv = names.map((c) => 1 / data.get(c).vol);
    const total = inv.reduce((a, b) => a + b, 0);
    names.forEach((c, i) => {
      const w = sign * (gross / 2) * (inv[i] / total);
      weights.set(c, Math.max(-PER_NAME_CAP, Math.min(PER_NAME_CAP, w)));
    });
  }
  return weights;
}

function roundQty(coin, qty) {
  const step = QTY_STEP[coin] || 0.01;
  const rounded = Math.floor(qty / step + 1e-9) * step;
  const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
  return rounded.toFixed(decimals);
}

async function placeOrder(coin, side, qtyStr) {
  if (!(Number(qtyStr) > 0)) return null;
  state.seq += 1;
  const order = {
    client_order_id: `mf1.${commit8}.${state.seq}`,
    symbol: `${coin}-PERP.HYPERLIQUID`,
    asset_class: 'crypto',
    side,
    type: 'market',
    qty: qtyStr,
    time_in_force: 'gtc',
  };
  if (dryRun) {
    log('DRY_RUN order', JSON.stringify(order));
    return order;
  }
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
    log(`${side} ${qtyStr} ${order.symbol} id=${order.client_order_id} status=${accepted.order?.status} filled=${accepted.order?.filled_qty}`);
    saveState();
    return accepted.order;
  } catch (err) {
    log(`order refused ${order.symbol}: ${err.message}`);
    saveState();
    return null;
  }
}

/** Trade toward a signed target quantity, chunked under the per-order cap. */
async function tradeTo(coin, heldQty, targetQty, price, equity) {
  let delta = targetQty - heldQty;
  const maxChunkQty = (MAX_ORDER_FRAC * equity) / price;
  let guard = 0;
  while (Math.abs(delta) * price >= 50 && guard < 24) {
    guard += 1;
    const chunk = Math.sign(delta) * Math.min(Math.abs(delta), maxChunkQty);
    const qtyStr = roundQty(coin, Math.abs(chunk));
    if (!(Number(qtyStr) > 0)) break;
    const before = delta;
    const placed = await placeOrder(coin, chunk > 0 ? 'buy' : 'sell', qtyStr);
    // A refused order (e.g. the venue's volume cap, seen live when adding to
    // AAVE) fills nothing: stop here instead of assuming the chunk landed
    // and marching on, so the next tick retries from the true held quantity
    // rather than compounding an underweight the book never chose.
    if (!placed) {
      log(`tradeTo ${coin}: chunk refused, leaving delta=${delta.toFixed(6)} for next tick`);
      break;
    }
    delta -= Math.sign(chunk) * Number(qtyStr);
    if (Math.abs(delta) >= Math.abs(before)) break;
  }
}

/** Flatten every open perp position at its exact held quantity. */
async function flatten(positions, reason) {
  let any = false;
  for (const p of positions) {
    const qty = Number(p.qty || 0);
    if (!qty) continue;
    const coin = String(p.symbol).replace('-PERP.HYPERLIQUID', '');
    if (!COINS.includes(coin)) continue;
    any = true;
    // Exact held quantity string, so the close leaves no dust.
    const qtyStr = String(p.qty).replace(/^-/, '');
    await placeOrder(coin, qty > 0 ? 'sell' : 'buy', qtyStr);
  }
  log(`flatten (${reason}) ${any ? 'orders sent' : 'already flat'}`);
}

async function cycle() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  const startEquity = Number(account.starting_cash || 100000);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = posList.items || [];
  const held = new Map(positions.map((p) => [String(p.symbol), Number(p.qty || 0)]));
  const today = utcDay();

  if (state.day !== today) {
    state.day = today;
    state.dayStartEquity = equity;
    saveState();
  }
  const dayRet = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  const cumRet = equity / startEquity - 1;
  log(`equity=${equity.toFixed(2)} cum=${(cumRet * 100).toFixed(2)}% day=${(dayRet * 100).toFixed(2)}% positions=${positions.filter((p) => Number(p.qty)).length}`);

  if (state.weekLocked) {
    if (positions.some((p) => Number(p.qty))) await flatten(positions, 'week locked');
    return;
  }
  if (Date.now() >= raceEnd - 30 * 60 * 1000) {
    await flatten(positions, 'race end');
    state.weekLocked = true; saveState();
    return;
  }
  if (cumRet >= WEEK_LOCK || cumRet <= WEEK_FLOOR) {
    await flatten(positions, cumRet >= WEEK_LOCK ? 'week profit lock' : 'week floor');
    state.weekLocked = true; saveState();
    return;
  }
  if (state.lockedDay === today) {
    if (positions.some((p) => Number(p.qty))) await flatten(positions, 'day locked');
    return;
  }
  if (dayRet >= DAY_TAKE_PROFIT || dayRet <= DAY_STOP) {
    await flatten(positions, dayRet >= DAY_TAKE_PROFIT ? 'day take-profit banked' : 'day stop');
    state.lockedDay = today; saveState();
    return;
  }

  // Skip the Hyperliquid fetch entirely once today's rebalance is done and
  // the last verified gross was at target: intraday price drift moves gross
  // only slightly, and fetching 9 coins of candles every 30-minute tick was
  // drawing HTTP 429s (2026-12-30, three ticks in a row) that also blocked
  // the top-up check. Bracket/lock checks above never need market data.
  if (state.lastRebalanceDay === today && (state.lastHeldGross || 0) >= grossTarget * 0.9) {
    log(`already rebalanced today, lastHeldGross=${state.lastHeldGross.toFixed(2)}; skipping market data fetch`);
    return;
  }
  const data = await marketData();
  const weights = targetWeights(data, grossTarget);
  const heldGross = COINS.reduce((a, c) => {
    const info = data.get(c);
    return a + (info ? Math.abs((held.get(`${c}-PERP.HYPERLIQUID`) || 0) * info.price) / equity : 0);
  }, 0);
  // Top up intraday when fills fell well short of target gross. Seen live on
  // 2026-12-29: the venue volume cap refused later AAVE chunks during the
  // daily rebalance, leaving gross at 1.56x vs the 1.8x target for the whole
  // day. The cap is a last-minute window, so a later tick can complete the
  // book; the 4%-of-equity no-trade band below keeps this from churning.
  const needRebalance = state.lastRebalanceDay !== today || heldGross < grossTarget * 0.9;
  state.lastHeldGross = heldGross; saveState();
  log(`scores ${[...data.entries()].sort((a, b) => b[1].score - a[1].score).map(([c, d]) => `${c}:${d.score.toFixed(2)}`).join(' ')} heldGross=${heldGross.toFixed(2)} rebalance=${needRebalance}`);
  if (!needRebalance) return;

  for (const coin of COINS) {
    const info = data.get(coin);
    if (!info) continue;
    const heldQty = held.get(`${coin}-PERP.HYPERLIQUID`) || 0;
    const targetQty = (weights.get(coin) * equity) / info.price;
    const deltaNotional = Math.abs((targetQty - heldQty) * info.price);
    const flattening = weights.get(coin) === 0 && heldQty !== 0;
    if (deltaNotional < MIN_TRADE_FRAC * equity && !flattening) continue;
    if (deltaNotional < 50) continue;
    await tradeTo(coin, heldQty, targetQty, info.price, equity);
  }
  state.lastRebalanceDay = today;
  saveState();
}

async function main() {
  log(`starting Hokage Neutral Crypto commit8=${commit8} gross=${grossTarget} dryRun=${dryRun}`);
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, 30 * 60 * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
