// Neovarch Oracle — Live Prediction Markets Bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Objective: maximize annualized MPPM(gamma = 10) across UTC daily splits with minimal max_drawdown.
//
// Architecture:
//   Sleeve 1 (Carry & Convergence, <= 45% equity):
//     Diversified high-probability (0.87-0.996) tight-spread YES & NO contracts on Polymarket,
//     prioritizing near-term resolution and low spread drag to harvest steady convergence to $1.00.
//   Sleeve 2 (Tight-Spread Orderbook Imbalance + Micro-Momentum, <= 18% equity):
//     Liquid mid-range contracts (0.12-0.88, spread <= 0.012) combining CLOB top-3 depth imbalance,
//     rolling EMA momentum, and 24h directional flow.
//   Risk & Compliance:
//     - 100% asset_class: "prediction", 100% tagged client_order_id = "mf1.<commit8>.<n>".
//     - Cash-only (no leverage), max single position 8% equity, max total deployed 65% equity.
//     - Max one contract per event_id (never self-hedging YES+NO).
//     - Per-position take-profit, trailing stop, hard stop-loss (-2.0% to -2.5%), stale time-stop.
//     - UTC-day drawdown breaker (-1.5%) and daily profit lock (+2.5%).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const CONFIG = {
  pollIntervalSec: Number(process.env.POLL_INTERVAL_SEC || '60'),
  universeRefreshMs: Number(process.env.UNIVERSE_REFRESH_MIN || '15') * 60_000,
  maxTotalExposureFrac: Number(process.env.MAX_TOTAL_EXPOSURE_FRAC || '0.65'),
  maxCarryExposureFrac: Number(process.env.MAX_CARRY_EXPOSURE_FRAC || '0.45'),
  maxMomExposureFrac: Number(process.env.MAX_MOM_EXPOSURE_FRAC || '0.18'),
  carryPosFrac: Number(process.env.CARRY_POS_FRAC || '0.075'),
  carryWidePosFrac: Number(process.env.CARRY_WIDE_POS_FRAC || '0.04'),
  momPosFrac: Number(process.env.MOM_POS_FRAC || '0.06'),
  maxCarryPositions: Number(process.env.MAX_CARRY_POSITIONS || '6'),
  maxMomPositions: Number(process.env.MAX_MOM_POSITIONS || '3'),
  minOrderUsd: Number(process.env.MIN_ORDER_USD || '250'),
  // Exit rules
  carryTakeProfitPct: 0.020,
  carryTrailTriggerPct: 0.012,
  carryTrailGivebackPct: 0.006,
  carryStopLossPct: -0.025,
  momTakeProfitPct: 0.030,
  momTightTakeProfitPct: 0.018,
  momTrailTriggerPct: 0.012,
  momTrailGivebackPct: 0.007,
  momStopLossPct: -0.020,
  momMaxHoldMs: 6 * HOUR_MS,
  // Portfolio daily guards (UTC calendar day to match MPPM splits)
  dailyLossStopPct: -0.015,
  dailyProfitLockPct: 0.025,
  // Target fills for hard gate (>= 10)
  minFillsTarget: 10,
  marketsReadLimit: 1200,
  stateFile: resolve(process.env.BOT_STATE_FILE || '../.bot-state.json'),
  dryRun: process.env.DRY_RUN === '1',
  runOnce: process.env.ONCE === '1',
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function utcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function floorTo(val, decimals = 2) {
  const scale = 10 ** decimals;
  return (Math.floor(val * scale + 1e-9) / scale).toFixed(decimals);
}

function loadState() {
  try {
    if (existsSync(CONFIG.stateFile)) {
      const parsed = JSON.parse(readFileSync(CONFIG.stateFile, 'utf8'));
      return {
        seq: Number(parsed.seq) || Math.floor(Date.now() / 1000),
        dailyStart: parsed.dailyStart || {},
        positionsMeta: parsed.positionsMeta || {},
        cooldowns: parsed.cooldowns || {},
        totalOrders: Number(parsed.totalOrders) || 0,
      };
    }
  } catch {}
  return {
    seq: Math.floor(Date.now() / 1000),
    dailyStart: {},
    positionsMeta: {},
    cooldowns: {},
    totalOrders: 0,
  };
}

function saveState(state) {
  try {
    writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
  } catch (e) {
    log(`warn: failed to save state: ${e.message}`);
  }
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    headers: {
      accept: 'application/json',
      'user-agent': 'NeovarchOracle/1.0',
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 250)}`);
  return JSON.parse(text);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    timeoutMs: 30_000,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

/** Deterministic predicted.gg Polymarket contract symbol builder. */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

function parseList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try { return JSON.parse(v); } catch { return []; }
  }
  return [];
}

/** Fetch all open tradable prediction instruments from predicted.gg. */
async function fetchOpenInstruments(baseUrl, apiKey) {
  const bySymbol = new Map();
  let cursor = '';
  do {
    const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await apiJson(baseUrl, apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${qs}`);
    for (const item of page.items ?? []) {
      bySymbol.set(item.symbol, {
        symbol: item.symbol,
        eventId: item.event_id || item.symbol,
        side: String(item.outcome_side || '').toUpperCase(),
        tradable: Boolean(item.tradable),
        closeOnly: Boolean(item.close_only),
        minQty: Number(item.min_qty || 5),
        qtyIncrement: Number(item.qty_increment || 0.01),
        priceIncrement: Number(item.price_increment || 0.01),
        name: item.name || item.symbol,
      });
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return bySymbol;
}

/** Match predicted.gg symbols against Polymarket Gamma markets for token IDs, volume, liquidity, endDate. */
async function matchGammaMarkets(instruments) {
  const matched = new Map();
  for (let offset = 0; offset < CONFIG.marketsReadLimit && matched.size < instruments.size; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const rows = await fetchJson(url, { timeoutMs: 20_000 });
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const m of rows) {
      if (!m.slug) continue;
      const tokens = parseList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const outcomes = parseList(m.outcomes);
      if (tokens.length < 2) continue;
      for (let i = 0; i < Math.min(tokens.length, 2); i++) {
        const side = (outcomes[i] ? String(outcomes[i]).toUpperCase() : (i === 0 ? 'YES' : 'NO'));
        if (side !== 'YES' && side !== 'NO') continue;
        const sym = contractSymbol(m.slug, side, String(tokens[i]));
        const inst = instruments.get(sym);
        if (!inst) continue;
        const raw1d = Number(m.oneDayPriceChange);
        const signed1d = Number.isFinite(raw1d) ? (side === 'YES' ? raw1d : -raw1d) : 0;
        matched.set(sym, {
          ...inst,
          token: String(tokens[i]),
          vol24: Number(m.volume24hr) || 0,
          liq: Number(m.liquidityNum || m.liquidity) || 0,
          endsAt: Date.parse(m.endDate || m.endDateIso || '') || (Date.now() + 365 * DAY_MS),
          signed1d,
          question: m.question || inst.name,
        });
      }
    }
    if (rows.length < 100) break;
  }
  return matched;
}

/** Batch-fetch Polymarket CLOB orderbooks for all tokens. */
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  // Batch in chunks of 100
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
      timeoutMs: 20_000,
    });
    for (const doc of docs ?? []) {
      const bids = (doc.bids ?? [])
        .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
        .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.price > 0 && l.size > 0)
        .sort((a, b) => b.price - a.price);
      const asks = (doc.asks ?? [])
        .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
        .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.price > 0 && l.size > 0)
        .sort((a, b) => a.price - b.price);
      if (bids.length === 0 || asks.length === 0) continue;
      const bid = bids[0].price;
      const ask = asks[0].price;
      if (ask <= bid - 1e-9 || bid <= 0 || ask >= 1) continue;
      const mid = (bid + ask) / 2;
      const spread = Math.max(0, ask - bid);
      const relSpread = spread / mid;
      const bidDepth3 = bids.slice(0, 3).reduce((s, l) => s + l.size * l.price, 0);
      const askDepth3 = asks.slice(0, 3).reduce((s, l) => s + l.size * l.price, 0);
      const imbalance = (bidDepth3 + askDepth3) > 0 ? (bidDepth3 - askDepth3) / (bidDepth3 + askDepth3) : 0;
      books.set(doc.asset_id, { bid, ask, mid, spread, relSpread, bidDepth3, askDepth3, imbalance });
    }
  }
  return books;
}

function ema(values, period) {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let val = values[0];
  for (let i = 1; i < values.length; i++) {
    val = values[i] * k + val * (1 - k);
  }
  return val;
}

async function placeOrder(ctx, orderBody, reason) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    asset_class: ASSET_CLASS,
    time_in_force: TIME_IN_FORCE,
    ...orderBody,
  };
  if (CONFIG.dryRun) {
    log(`[DRY_RUN] ORDER ${clientOrderId} ${payload.side.toUpperCase()} ${payload.symbol} ${payload.notional ? '$' + payload.notional : 'qty=' + payload.qty} | ${reason}`);
    ctx.state.totalOrders += 1;
    return { dryRun: true, clientOrderId };
  }
  const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  ctx.state.totalOrders += 1;
  saveState(ctx.state);
  const ord = accepted?.order || accepted;
  log(`ORDER ${clientOrderId} ${payload.side.toUpperCase()} ${payload.symbol} ${payload.notional ? '$' + payload.notional : 'qty=' + payload.qty} -> id=${ord?.id ?? '?'} status=${ord?.status ?? 'accepted'} | ${reason}`);
  return accepted;
}

async function refreshUniverse(ctx) {
  const instruments = await fetchOpenInstruments(ctx.baseUrl, ctx.apiKey);
  const matched = await matchGammaMarkets(instruments);
  ctx.universe = matched;
  ctx.lastUniverseAt = Date.now();
  log(`Universe refreshed: ${matched.size}/${instruments.size} open prediction contracts matched`);
}

async function step(ctx) {
  if (!ctx.universe || Date.now() - ctx.lastUniverseAt >= CONFIG.universeRefreshMs) {
    await refreshUniverse(ctx);
  }

  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }

  // Track UTC daily starting equity (aligns with MPPM UTC calendar-day splits)
  const day = utcDayKey();
  if (!ctx.state.dailyStart[day]) {
    ctx.state.dailyStart[day] = equity;
    saveState(ctx.state);
  }
  const dayStart = ctx.state.dailyStart[day];
  const dayRet = (equity - dayStart) / dayStart;
  const dailyDrawdownHalted = dayRet <= CONFIG.dailyLossStopPct;
  const dailyProfitLocked = dayRet >= CONFIG.dailyProfitLockPct;

  // Build map of open prediction positions
  const positions = new Map();
  let totalMarketValue = 0;
  const heldEvents = new Set();
  for (const p of posList.items ?? []) {
    const qty = Number(p.qty ?? 0);
    if (!(qty > 0)) continue;
    const sym = String(p.symbol);
    const avgEntry = Number(p.avg_entry_price ?? p.avg_cost ?? p.cost_basis ?? 0);
    const mv = Number(p.market_value ?? 0);
    totalMarketValue += Math.max(0, mv);
    const meta = ctx.universe.get(sym);
    if (meta) heldEvents.add(meta.eventId);
    positions.set(sym, {
      symbol: sym,
      qty,
      qtyText: String(p.qty),
      avgEntry: Number.isFinite(avgEntry) && avgEntry > 0 ? avgEntry : null,
      marketValue: mv,
    });
  }

  // Fetch all Polymarket CLOB books in one batch
  const tokens = [...ctx.universe.values()].map((c) => c.token);
  const books = await fetchBooks(tokens);

  const now = Date.now();
  // Update rolling price history
  for (const c of ctx.universe.values()) {
    const book = books.get(c.token);
    if (!book) continue;
    const rec = ctx.history.get(c.symbol);
    const prices = rec && now - rec.at <= 5 * CONFIG.pollIntervalSec * 1000 ? rec.prices : [];
    prices.push(book.mid);
    if (prices.length > 36) prices.shift();
    ctx.history.set(c.symbol, { at: now, prices });
  }

  // Count current sleeves
  let carryCount = 0;
  let carryValue = 0;
  let momCount = 0;
  let momValue = 0;

  // --- PHASE 1: MANAGE EXISTING POSITIONS (exits, trailing stops, stop losses) ---
  for (const [sym, pos] of positions.entries()) {
    const c = ctx.universe.get(sym);
    const book = c ? books.get(c.token) : null;
    if (!ctx.state.positionsMeta[sym]) {
      ctx.state.positionsMeta[sym] = {
        sleeve: (pos.avgEntry ?? book?.mid ?? 0.5) >= 0.86 ? 'carry' : 'momentum',
        entryPrice: pos.avgEntry ?? book?.mid ?? 0.5,
        peakPrice: book?.bid ?? pos.avgEntry ?? 0.5,
        enteredAt: now,
        tranches: 1,
      };
    }
    const pm = ctx.state.positionsMeta[sym];
    const markBid = book ? book.bid : (pos.marketValue > 0 ? pos.marketValue / pos.qty : pm.entryPrice);
    if (markBid > pm.peakPrice) pm.peakPrice = markBid;

    const entry = pos.avgEntry || pm.entryPrice || markBid;
    const ret = entry > 0 ? (markBid - entry) / entry : 0;
    const peakRet = entry > 0 ? (pm.peakPrice - entry) / entry : 0;
    const drawFromPeak = pm.peakPrice > 0 ? (markBid - pm.peakPrice) / pm.peakPrice : 0;
    const holdMs = now - (pm.enteredAt || now);
    const hoursToEnd = c ? (c.endsAt - now) / HOUR_MS : 9999;

    const isCarry = pm.sleeve === 'carry';
    const tp = isCarry
      ? CONFIG.carryTakeProfitPct
      : (book && book.spread <= 0.004 ? CONFIG.momTightTakeProfitPct : CONFIG.momTakeProfitPct);
    const sl = dailyDrawdownHalted
      ? -0.012
      : (isCarry ? CONFIG.carryStopLossPct : CONFIG.momStopLossPct);
    const trailTrig = isCarry ? CONFIG.carryTrailTriggerPct : CONFIG.momTrailTriggerPct;
    const trailGive = dailyProfitLocked
      ? 0.005
      : (isCarry ? CONFIG.carryTrailGivebackPct : CONFIG.momTrailGivebackPct);

    let exitReason = null;
    // Near-certainty imminent settlement: hold to $1.00 unless thesis breaks
    const holdToSettle = isCarry && hoursToEnd <= 48 && markBid >= 0.985;

    if (!holdToSettle) {
      if (ret <= sl) {
        exitReason = `stop-loss (${(ret * 100).toFixed(2)}% <= ${(sl * 100).toFixed(2)}%)`;
      } else if (peakRet >= trailTrig && drawFromPeak <= -trailGive) {
        exitReason = `trailing-stop (ret=${(ret * 100).toFixed(2)}%, peak=${(peakRet * 100).toFixed(2)}%)`;
      } else if (ret >= tp) {
        exitReason = `take-profit (${(ret * 100).toFixed(2)}% >= ${(tp * 100).toFixed(2)}%)`;
      } else if (!isCarry && holdMs >= CONFIG.momMaxHoldMs && ret < 0.005) {
        exitReason = `time-stop (held ${(holdMs / HOUR_MS).toFixed(1)}h, ret=${(ret * 100).toFixed(2)}%)`;
      } else if (!isCarry && holdMs >= 15 * 60_000 && book) {
        const hist = ctx.history.get(sym)?.prices || [];
        if (hist.length >= 12) {
          const fast = ema(hist.slice(-4), 4);
          const slow = ema(hist.slice(-12), 12);
          if ((fast - slow) / slow <= -0.004 && book.imbalance < -0.15) {
            exitReason = `momentum-reversal (ema=${(((fast - slow) / slow) * 100).toFixed(2)}%, imb=${book.imbalance.toFixed(2)})`;
          }
        }
      }
    }

    if (exitReason) {
      try {
        await placeOrder(ctx, {
          symbol: sym,
          side: 'sell',
          type: 'market',
          qty: pos.qtyText,
        }, exitReason);
        delete ctx.state.positionsMeta[sym];
        ctx.state.cooldowns[sym] = now + 30 * 60_000;
        totalMarketValue = Math.max(0, totalMarketValue - pos.marketValue);
        continue;
      } catch (e) {
        log(`warn: exit failed for ${sym}: ${e.message}`);
      }
    }

    if (isCarry) {
      carryCount += 1;
      carryValue += pos.marketValue;
    } else {
      momCount += 1;
      momValue += pos.marketValue;
    }
  }

  // Prune stale metadata for closed/settled positions
  for (const sym of Object.keys(ctx.state.positionsMeta)) {
    if (!positions.has(sym)) delete ctx.state.positionsMeta[sym];
  }

  log(
    `Tick | eq=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} exp=${((totalMarketValue / equity) * 100).toFixed(1)}% ` +
    `day=${(dayRet * 100).toFixed(2)}% pos=${positions.size} (carry=${carryCount}, mom=${momCount}) orders=${ctx.state.totalOrders}` +
    (dailyDrawdownHalted ? ' [DD_HALT]' : '') + (dailyProfitLocked ? ' [PROFIT_LOCK]' : ''),
  );

  if (dailyDrawdownHalted) {
    saveState(ctx.state);
    return;
  }

  const sizeMult = dailyProfitLocked ? 0.5 : 1.0;
  let availableExposure = Math.max(0, equity * CONFIG.maxTotalExposureFrac - totalMarketValue);
  let availableCash = Math.max(0, cash - equity * 0.30);

  // --- PHASE 2: SLEEVE 1 (NEAR-CERTAINTY CARRY & CONVERGENCE) ---
  const carryCandidates = [];
  for (const c of ctx.universe.values()) {
    if (!c.tradable || c.closeOnly) continue;
    if (positions.has(c.symbol)) continue;
    if (heldEvents.has(c.eventId)) continue;
    if ((ctx.state.cooldowns[c.symbol] || 0) > now) continue;
    const book = books.get(c.token);
    if (!book) continue;

    const hoursToEnd = (c.endsAt - now) / HOUR_MS;
    if (hoursToEnd < 0.5) continue;

    const isImminent = hoursToEnd <= 60;
    const maxSpread = isImminent ? 0.04 : 0.015;
    const maxRelSpread = isImminent ? 0.045 : 0.018;

    if (book.ask < 0.87 || book.ask > 0.9965) continue;
    if (book.spread > maxSpread || book.relSpread > maxRelSpread) continue;
    if (c.liq < 20_000 || c.vol24 < 20_000) continue;
    if (book.bidDepth3 < 150 || book.askDepth3 < 150) continue;
    // Avoid contracts currently crashing on news
    if (c.signed1d < -0.05) continue;

    const gainToPar = (1.0 - book.ask) / book.ask;
    const horizonDays = Math.max(1, Math.min(90, hoursToEnd / 24));
    const score = (gainToPar / Math.sqrt(horizonDays)) - 1.5 * book.relSpread + 0.002 * Math.max(0, c.signed1d) + (isImminent ? 0.005 : 0);
    // Require net positive carry after spread (or ultra-tight 0.001-0.002 spread near-certainty)
    if (gainToPar <= book.relSpread * 0.8 && !isImminent) continue;
    carryCandidates.push({ c, book, score, hoursToEnd, gainToPar, isImminent });
  }
  carryCandidates.sort((a, b) => b.score - a.score);

  let ordersThisTick = 0;
  for (const cand of carryCandidates) {
    if (carryCount >= CONFIG.maxCarryPositions || ordersThisTick >= 3) break;
    const carryRoom = equity * CONFIG.maxCarryExposureFrac - carryValue;
    if (carryRoom < CONFIG.minOrderUsd || availableExposure < CONFIG.minOrderUsd || availableCash < CONFIG.minOrderUsd) break;
    if (heldEvents.has(cand.c.eventId)) continue;

    const baseFrac = cand.book.spread > 0.015 ? CONFIG.carryWidePosFrac : CONFIG.carryPosFrac;
    // If we still need fills to comfortably pass the 10-fill hard gate, split ultra-tight carry entries into 2 tranches
    const splitForFills = ctx.state.totalOrders < CONFIG.minFillsTarget && cand.book.spread <= 0.003 ? 0.55 : 1.0;
    const targetUsd = Math.min(
      equity * baseFrac * sizeMult * splitForFills,
      carryRoom,
      availableExposure,
      availableCash,
      equity * 0.12, // strict cap well below 25%
    );
    const estQty = targetUsd / cand.book.ask;
    if (targetUsd < CONFIG.minOrderUsd || estQty < cand.c.minQty) continue;

    try {
      await placeOrder(ctx, {
        symbol: cand.c.symbol,
        side: 'buy',
        type: 'market',
        notional: targetUsd.toFixed(2),
      }, `carry ask=${cand.book.ask.toFixed(3)} spr=${cand.book.spread.toFixed(3)} endsIn=${cand.hoursToEnd.toFixed(0)}h score=${cand.score.toFixed(4)}`);
      ctx.state.positionsMeta[cand.c.symbol] = {
        sleeve: 'carry',
        entryPrice: cand.book.ask,
        peakPrice: cand.book.bid,
        enteredAt: now,
        tranches: 1,
      };
      heldEvents.add(cand.c.eventId);
      carryCount += 1;
      carryValue += targetUsd;
      availableExposure -= targetUsd;
      availableCash -= targetUsd;
      ordersThisTick += 1;
    } catch (e) {
      log(`warn: carry buy failed for ${cand.c.symbol}: ${e.message}`);
    }
  }

  // --- PHASE 3: SLEEVE 2 (TIGHT-SPREAD ORDERBOOK IMBALANCE + MICRO-MOMENTUM) ---
  const momCandidates = [];
  for (const c of ctx.universe.values()) {
    if (!c.tradable || c.closeOnly) continue;
    if (positions.has(c.symbol)) continue;
    if (heldEvents.has(c.eventId)) continue;
    if ((ctx.state.cooldowns[c.symbol] || 0) > now) continue;
    const book = books.get(c.token);
    if (!book) continue;

    const hoursToEnd = (c.endsAt - now) / HOUR_MS;
    if (hoursToEnd < 4) continue;
    if (book.ask < 0.12 || book.ask > 0.88) continue;
    if (book.spread > 0.012 || book.relSpread > 0.025) continue;
    if (c.vol24 < 40_000 || c.liq < 25_000) continue;
    if (book.bidDepth3 < 200 || book.askDepth3 < 200) continue;
    if (c.signed1d < -0.05) continue;

    const hist = ctx.history.get(c.symbol)?.prices || [];
    let momSignal = 0;
    let triggerKind = '';
    if (hist.length >= 12) {
      const fast = ema(hist.slice(-4), 4);
      const slow = ema(hist.slice(-12), 12);
      const diff = (fast - slow) / slow;
      if (diff >= 0.0025 && book.imbalance >= 0.10) {
        momSignal = diff * 10 + book.imbalance * 0.5;
        triggerKind = `ema=${(diff * 100).toFixed(2)}% imb=${book.imbalance.toFixed(2)}`;
      }
    } else if (c.signed1d >= 0.01 && book.imbalance >= 0.20 && book.spread <= 0.010) {
      // Warm-start high-conviction flow + orderbook support
      momSignal = c.signed1d * 2 + book.imbalance * 0.5;
      triggerKind = `flow1d=${(c.signed1d * 100).toFixed(1)}% imb=${book.imbalance.toFixed(2)}`;
    }

    if (momSignal > 0) {
      const score = momSignal - book.relSpread * 2;
      if (score > 0) {
        momCandidates.push({ c, book, score, triggerKind });
      }
    }
  }
  momCandidates.sort((a, b) => b.score - a.score);

  for (const cand of momCandidates) {
    if (momCount >= CONFIG.maxMomPositions || ordersThisTick >= 4) break;
    const momRoom = equity * CONFIG.maxMomExposureFrac - momValue;
    if (momRoom < CONFIG.minOrderUsd || availableExposure < CONFIG.minOrderUsd || availableCash < CONFIG.minOrderUsd) break;
    if (heldEvents.has(cand.c.eventId)) continue;

    const targetUsd = Math.min(
      equity * CONFIG.momPosFrac * sizeMult,
      momRoom,
      availableExposure,
      availableCash,
      equity * 0.10,
    );
    const estQty = targetUsd / cand.book.ask;
    if (targetUsd < CONFIG.minOrderUsd || estQty < cand.c.minQty) continue;

    try {
      await placeOrder(ctx, {
        symbol: cand.c.symbol,
        side: 'buy',
        type: 'market',
        notional: targetUsd.toFixed(2),
      }, `momentum ask=${cand.book.ask.toFixed(3)} spr=${cand.book.spread.toFixed(3)} ${cand.triggerKind}`);
      ctx.state.positionsMeta[cand.c.symbol] = {
        sleeve: 'momentum',
        entryPrice: cand.book.ask,
        peakPrice: cand.book.bid,
        enteredAt: now,
        tranches: 1,
      };
      heldEvents.add(cand.c.eventId);
      momCount += 1;
      momValue += targetUsd;
      availableExposure -= targetUsd;
      availableCash -= targetUsd;
      ordersThisTick += 1;
    } catch (e) {
      log(`warn: momentum buy failed for ${cand.c.symbol}: ${e.message}`);
    }
  }

  // --- PHASE 4: TOP-UP TRANCHE FOR FILL-GATE ASSURANCE ---
  if (ctx.state.totalOrders < CONFIG.minFillsTarget && ordersThisTick < 2 && availableExposure >= CONFIG.minOrderUsd && availableCash >= CONFIG.minOrderUsd) {
    for (const [sym, pos] of positions.entries()) {
      const pm = ctx.state.positionsMeta[sym];
      const c = ctx.universe.get(sym);
      const book = c ? books.get(c.token) : null;
      if (!pm || pm.sleeve !== 'carry' || (pm.tranches || 1) >= 2 || !c || !book) continue;
      if (book.spread > 0.003 || !c.tradable || c.closeOnly) continue;
      if (now - pm.enteredAt < CONFIG.pollIntervalSec * 1000) continue;
      const addUsd = Math.min(equity * 0.035 * sizeMult, availableExposure, availableCash);
      if (addUsd < CONFIG.minOrderUsd || addUsd / book.ask < c.minQty) continue;
      try {
        await placeOrder(ctx, {
          symbol: sym,
          side: 'buy',
          type: 'market',
          notional: addUsd.toFixed(2),
        }, `carry-tranche2 ask=${book.ask.toFixed(3)} spr=${book.spread.toFixed(3)}`);
        pm.tranches = 2;
        availableExposure -= addUsd;
        availableCash -= addUsd;
        ordersThisTick += 1;
        break;
      } catch (e) {
        log(`warn: tranche2 failed for ${sym}: ${e.message}`);
      }
    }
  }

  saveState(ctx.state);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error(`RACE_COMMIT8 must be 8 hex chars, got "${commit8}"`);
  }

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    state: loadState(),
    universe: null,
    lastUniverseAt: 0,
    history: new Map(),
  };

  log(`Neovarch Oracle starting | commit8=${commit8} dryRun=${CONFIG.dryRun} once=${CONFIG.runOnce} poll=${CONFIG.pollIntervalSec}s`);

  do {
    try {
      await step(ctx);
    } catch (err) {
      log(`ERROR in tick: ${err.message}`);
    }
    if (CONFIG.runOnce) break;
    await new Promise((r) => setTimeout(r, CONFIG.pollIntervalSec * 1000));
  } while (true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
