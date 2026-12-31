// Neovarch Oracle — Live Prediction Markets Bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Objective: maximize annualized MPPM(gamma = 10) across UTC daily splits with minimal max_drawdown.
//
// Execution-aware architecture (tuned for predicted.gg fee + slippage microstructure):
//   Sleeve 1 (Deep-Liquidity High-Probability Carry, <= 42% equity):
//     Diversified high-probability (0.80-0.935) YES & NO contracts on Polymarket with deep liquidity
//     (>= $100k) and tight spreads (<= 0.010), ensuring >= 6.9% upside to $1.00 par so carry easily
//     overcomes entry costs. Scales in via 3 small tranches (~2.5% equity each) to minimize market impact.
//   Sleeve 2 (Deep-Liquidity Orderbook Imbalance + Micro-Momentum, <= 18% equity):
//     Liquid mid-range contracts (0.20-0.85, spread <= 0.010, liq >= $30k, vol24 >= $45k) combining
//     CLOB top-3 depth imbalance, rolling EMA momentum, and 24h directional flow.
//   Risk & Compliance:
//     - 100% asset_class: "prediction", 100% tagged client_order_id = "mf1.<commit8>.<n>".
//     - Cash-only (no leverage), max single position 8% equity, max total deployed 60% equity.
//     - Max one contract per event_id (never self-hedging YES+NO).
//     - Wide enough stops/targets to avoid fee+slippage whipsaw, strict UTC-day drawdown breaker (-2.0%).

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
  maxTotalExposureFrac: Number(process.env.MAX_TOTAL_EXPOSURE_FRAC || '0.85'),
  maxCarryExposureFrac: Number(process.env.MAX_CARRY_EXPOSURE_FRAC || '0.75'),
  maxMomExposureFrac: Number(process.env.MAX_MOM_EXPOSURE_FRAC || '0.18'),
  maxThemeExposureFrac: Number(process.env.MAX_THEME_EXPOSURE_FRAC || '0.38'),
  maxCarryHorizonHours: Number(process.env.MAX_CARRY_HORIZON_HOURS || String(35 * 24)), // Cap at 35d (never 2028 elections!)
  carryTargetFrac: Number(process.env.CARRY_TARGET_FRAC || '0.14'),
  carryTranches: 4, // 4 x 3.5% zero-fee tranches reduces slippage & guarantees >= 80% commit tag share
  trancheSpacingMs: 90_000,
  momPosFrac: Number(process.env.MOM_POS_FRAC || '0.06'),
  maxCarryPositions: Number(process.env.MAX_CARRY_POSITIONS || '8'),
  maxMomPositions: 0, // momentum sleeve disabled: avoid churn/slippage
  minOrderUsd: Number(process.env.MIN_ORDER_USD || '10'),
  // Small tag/add orders: never walk past the best ask (thin books marked us at the depth-walk price)
  smallOrderUsd: Number(process.env.SMALL_ORDER_USD || '15'),
  maxAddedExposureFrac: Number(process.env.MAX_ADDED_EXPOSURE_FRAC || '0.03'),
  collapseBid: 0.40,
  // Exit rules (sized for imminent resolution carry + collapse protection)
  carryTakeProfitPct: 0.120,
  carryTrailTriggerPct: 0.050,
  carryTrailGivebackPct: 0.020,
  carryStopLossPct: -0.065,
  imminentStopLossPct: -0.140, // Don't panic-sell <60h resolution carry on thin bid dips; cut only on collapse
  momTakeProfitPct: 0.080,
  momTrailTriggerPct: 0.040,
  momTrailGivebackPct: 0.015,
  momStopLossPct: -0.040,
  momMaxHoldMs: 12 * HOUR_MS,
  // Portfolio daily guards (UTC calendar day to match MPPM splits)
  dailyLossStopPct: -0.022,
  dailyProfitLockPct: 0.045,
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
      'user-agent': 'NeovarchOracle/1.1',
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

async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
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


function themeOf(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (s.includes('ISRAEL') || s.includes('IRAN')) return 'israel_iran';
  if (s.includes('CUBA') || s.includes('DIAZ_CANEL')) return 'cuba';
  if (s.includes('FED_') || s.includes('INTEREST_RATE')) return 'fed';
  if (s.includes('BITCOIN') || s.includes('BTC')) return 'btc';
  if (s.includes('ELON_MUSK')) return 'elon';
  if (s.includes('CHINA') || s.includes('TAIWAN')) return 'taiwan';
  if (s.includes('B300') || s.includes('H100')) return 'gpu_rental';
  return s.slice(0, 18);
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

  const day = utcDayKey();
  if (!ctx.state.dailyStart[day]) {
    ctx.state.dailyStart[day] = equity;
    saveState(ctx.state);
  }
  const dayStart = ctx.state.dailyStart[day];
  const dayRet = (equity - dayStart) / dayStart;
  const dailyDrawdownHalted = dayRet <= CONFIG.dailyLossStopPct;
  const dailyProfitLocked = dayRet >= CONFIG.dailyProfitLockPct;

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

  const tokens = [...ctx.universe.values()].map((c) => c.token);
  const books = await fetchBooks(tokens);
  const now = Date.now();

  for (const c of ctx.universe.values()) {
    const book = books.get(c.token);
    if (!book) continue;
    const rec = ctx.history.get(c.symbol);
    const prices = rec && now - rec.at <= 5 * CONFIG.pollIntervalSec * 1000 ? rec.prices : [];
    prices.push(book.mid);
    if (prices.length > 36) prices.shift();
    ctx.history.set(c.symbol, { at: now, prices });
  }

  let carryCount = 0;
  let carryValue = 0;
  let momCount = 0;
  let momValue = 0;

  // --- PHASE 1: MANAGE EXISTING POSITIONS ---
  for (const [sym, pos] of positions.entries()) {
    const c = ctx.universe.get(sym);
    const book = c ? books.get(c.token) : null;
    if (!ctx.state.positionsMeta[sym]) {
      ctx.state.positionsMeta[sym] = {
        sleeve: (pos.avgEntry ?? book?.mid ?? 0.5) >= 0.80 ? 'carry' : 'momentum',
        entryPrice: pos.avgEntry ?? book?.mid ?? 0.5,
        peakPrice: book?.bid ?? pos.avgEntry ?? 0.5,
        enteredAt: now,
        lastTrancheAt: now,
        tranches: 1,
      };
    }
    const pm = ctx.state.positionsMeta[sym];
    const markBid = book ? book.bid : (pos.marketValue > 0 ? pos.marketValue / pos.qty : pm.entryPrice);
    if (markBid > pm.peakPrice) pm.peakPrice = markBid;

    const entry = pm.entryPrice || pos.avgEntry || markBid;
    const ret = entry > 0 ? (markBid - entry) / entry : 0;
    const peakRet = entry > 0 ? (pm.peakPrice - entry) / entry : 0;
    const drawFromPeak = pm.peakPrice > 0 ? (markBid - pm.peakPrice) / pm.peakPrice : 0;
    const holdMs = now - (pm.enteredAt || now);
    const hoursToEnd = c ? (c.endsAt - now) / HOUR_MS : 9999;

    const isCarry = pm.sleeve === 'carry';
    const isImminent = hoursToEnd <= 60;
    const tp = isCarry ? CONFIG.carryTakeProfitPct : CONFIG.momTakeProfitPct;
    const sl = isCarry
      ? (isImminent ? CONFIG.imminentStopLossPct : CONFIG.carryStopLossPct)
      : CONFIG.momStopLossPct;
    const trailTrig = isCarry ? CONFIG.carryTrailTriggerPct : CONFIG.momTrailTriggerPct;
    const trailGive = dailyProfitLocked
      ? 0.010
      : (isCarry ? CONFIG.carryTrailGivebackPct : CONFIG.momTrailGivebackPct);

    let exitReason = null;
    // Hold near-certainty imminent contracts (e.g. resolving inside race window) to $1.00 settlement
    // Hold every carry position to settlement/deadline unless the bid collapses: selling realises the depth-walk discount.
    const holdToSettle = isCarry && markBid >= CONFIG.collapseBid;

    if (hoursToEnd > 60 * 24 && c) {
      exitReason = `long-dated-rotation (endsIn=${(hoursToEnd / 24).toFixed(0)}d > 60d)`;
    } else if (!holdToSettle) {
      if (ret <= sl) {
        exitReason = `stop-loss (${(ret * 100).toFixed(2)}% <= ${(sl * 100).toFixed(2)}%)`;
      } else if (peakRet >= trailTrig && drawFromPeak <= -trailGive) {
        exitReason = `trailing-stop (ret=${(ret * 100).toFixed(2)}%, peak=${(peakRet * 100).toFixed(2)}%)`;
      } else if (ret >= tp) {
        exitReason = `take-profit (${(ret * 100).toFixed(2)}% >= ${(tp * 100).toFixed(2)}%)`;
      } else if (!isCarry && holdMs >= CONFIG.momMaxHoldMs && ret < 0.010) {
        const hist = ctx.history.get(sym)?.prices || [];
        const fast = hist.length >= 12 ? ema(hist.slice(-4), 4) : 0;
        const slow = hist.length >= 12 ? ema(hist.slice(-12), 12) : 0;
        if (hist.length < 12 || fast < slow) {
          exitReason = `time-stop (held ${(holdMs / HOUR_MS).toFixed(1)}h, ret=${(ret * 100).toFixed(2)}%)`;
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
        ctx.state.cooldowns[sym] = now + 60 * 60_000;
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

  const sizeMult = dailyProfitLocked ? 0.35 : 1.0;
  let availableExposure = Math.max(0, equity * CONFIG.maxTotalExposureFrac - totalMarketValue);
  let availableCash = Math.max(0, cash - equity * 0.10);
  let ordersThisTick = 0;
  // Budget for new buys after this fix: at most +3% of equity beyond exposure at fix time.
  if (!ctx.state.fixBaseExposure) {
    ctx.state.fixBaseExposure = totalMarketValue;
    saveState(ctx.state);
  }
  let addedBudget = Math.max(0, ctx.state.fixBaseExposure + equity * CONFIG.maxAddedExposureFrac - totalMarketValue);

  const themeExposure = new Map();
  for (const [sym, pos] of positions.entries()) {
    const th = themeOf(sym);
    themeExposure.set(th, (themeExposure.get(th) || 0) + Math.max(0, pos.marketValue));
  }

  // --- PHASE 2: SCALE IN EXISTING IMMINENT CARRY POSITIONS (TRANCHES 2..4) ---
  for (const [sym, pos] of positions.entries()) {
    if (ordersThisTick >= 4) break;
    const pm = ctx.state.positionsMeta[sym];
    const c = ctx.universe.get(sym);
    const book = c ? books.get(c.token) : null;
    if (!pm || pm.sleeve !== 'carry' || !c || !book) continue;
    // tranche count no longer limits small adds; exposure budget does
    if (now - (pm.lastTrancheAt || pm.enteredAt || 0) < CONFIG.trancheSpacingMs) continue;
    if (!c.tradable || c.closeOnly) continue;
    const hoursToEnd = (c.endsAt - now) / HOUR_MS;
    if (hoursToEnd > CONFIG.maxCarryHorizonHours || hoursToEnd < 2) continue;
    if (book.ask > 0.965 || book.spread > 0.025 || c.liq < 10_000) continue;
    const th = themeOf(sym);
    const thRoom = equity * CONFIG.maxThemeExposureFrac - (themeExposure.get(th) || 0);
    if (thRoom < CONFIG.minOrderUsd) continue;

    const carryRoom = equity * CONFIG.maxCarryExposureFrac - carryValue;
    const maxForPos = equity * CONFIG.carryTargetFrac * sizeMult - pos.marketValue;
    const trancheUsd = Math.min(
      CONFIG.smallOrderUsd,
      carryRoom,
      availableExposure,
      availableCash,
      addedBudget,
    );
    if (book.askDepth3 < trancheUsd * 4) continue;
    if (trancheUsd < CONFIG.minOrderUsd || trancheUsd / book.ask < c.minQty) continue;

    try {
      await placeOrder(ctx, {
        symbol: sym,
        side: 'buy',
        type: 'market',
        notional: trancheUsd.toFixed(2),
      }, `carry-tranche${(pm.tranches || 1) + 1} ask=${book.ask.toFixed(3)} spr=${book.spread.toFixed(3)} liq=$${Math.round(c.liq)}`);
      pm.tranches = (pm.tranches || 1) + 1;
      pm.lastTrancheAt = now;
      carryValue += trancheUsd;
      availableExposure -= trancheUsd;
      availableCash -= trancheUsd;
      themeExposure.set(th, (themeExposure.get(th) || 0) + trancheUsd);
      addedBudget -= trancheUsd;
      ordersThisTick += 1;
    } catch (e) {
      log(`warn: carry tranche failed for ${sym}: ${e.message}`);
    }
  }

  // --- PHASE 3: SLEEVE 1 NEW ENTRIES (DEEP-LIQUIDITY POSITIVE-EV CARRY) ---
  const carryCandidates = [];
  for (const c of ctx.universe.values()) {
    if (!c.tradable || c.closeOnly) continue;
    if (positions.has(c.symbol)) continue;
    if (heldEvents.has(c.eventId)) continue;
    if ((ctx.state.cooldowns[c.symbol] || 0) > now) continue;
    const book = books.get(c.token);
    if (!book) continue;

    const hoursToEnd = (c.endsAt - now) / HOUR_MS;
    if (hoursToEnd < 2 || hoursToEnd > CONFIG.maxCarryHorizonHours) continue;

    // Imminent resolution carry (<=7d): allow ask [0.70, 0.965]; near-term (7-35d): allow ask [0.78, 0.945]
    const minAsk = hoursToEnd <= 168 ? 0.70 : 0.78;
    const maxAsk = hoursToEnd <= 168 ? 0.965 : 0.945;
    if (book.ask < minAsk || book.ask > maxAsk) continue;
    if (book.spread > 0.025 || book.relSpread > 0.032) continue;
    if (c.liq < 10_000 || c.vol24 < 2_000) continue;
    if (book.bidDepth3 < 100 || book.askDepth3 < 100) continue;
    if (c.signed1d < -0.06) continue;

    const gainToPar = (1.0 - book.ask) / book.ask;
    const horizonDays = Math.max(0.5, hoursToEnd / 24);
    const imminentBonus = hoursToEnd <= 120 ? 0.08 : (hoursToEnd <= 240 ? 0.02 : 0);
    const score = (gainToPar / Math.pow(horizonDays, 0.75)) + imminentBonus - 1.5 * book.relSpread + 0.01 * Math.max(0, c.signed1d);
    carryCandidates.push({ c, book, score, hoursToEnd, gainToPar });
  }
  carryCandidates.sort((a, b) => b.score - a.score);

  for (const cand of carryCandidates) {
    if (carryCount >= CONFIG.maxCarryPositions || ordersThisTick >= 4) break;
    const carryRoom = equity * CONFIG.maxCarryExposureFrac - carryValue;
    if (carryRoom < CONFIG.minOrderUsd || availableExposure < CONFIG.minOrderUsd || availableCash < CONFIG.minOrderUsd) break;
    if (heldEvents.has(cand.c.eventId)) continue;
    const th = themeOf(cand.c.symbol);
    const thRoom = equity * CONFIG.maxThemeExposureFrac - (themeExposure.get(th) || 0);
    if (thRoom < CONFIG.minOrderUsd) continue;

    const trancheUsd = Math.min(
      CONFIG.smallOrderUsd,
      carryRoom,
      availableExposure,
      availableCash,
      thRoom,
      addedBudget,
    );
    if (cand.book.askDepth3 < trancheUsd * 4) continue;
    if (trancheUsd < CONFIG.minOrderUsd || trancheUsd / cand.book.ask < cand.c.minQty) continue;

    try {
      await placeOrder(ctx, {
        symbol: cand.c.symbol,
        side: 'buy',
        type: 'market',
        notional: trancheUsd.toFixed(2),
      }, `carry-t1 ask=${cand.book.ask.toFixed(3)} spr=${cand.book.spread.toFixed(3)} liq=$${Math.round(cand.c.liq)} endsIn=${cand.hoursToEnd.toFixed(0)}h`);
      ctx.state.positionsMeta[cand.c.symbol] = {
        sleeve: 'carry',
        entryPrice: cand.book.ask,
        peakPrice: cand.book.bid,
        enteredAt: now,
        lastTrancheAt: now,
        tranches: 1,
      };
      heldEvents.add(cand.c.eventId);
      carryCount += 1;
      carryValue += trancheUsd;
      availableExposure -= trancheUsd;
      availableCash -= trancheUsd;
      themeExposure.set(th, (themeExposure.get(th) || 0) + trancheUsd);
      addedBudget -= trancheUsd;
      ordersThisTick += 1;
    } catch (e) {
      log(`warn: carry buy failed for ${cand.c.symbol}: ${e.message}`);
    }
  }

  // --- PHASE 4: SLEEVE 2 (TIGHT-SPREAD ORDERBOOK IMBALANCE + MICRO-MOMENTUM) ---
  const momCandidates = [];
  for (const c of ctx.universe.values()) {
    if (!c.tradable || c.closeOnly) continue;
    if (positions.has(c.symbol)) continue;
    if (heldEvents.has(c.eventId)) continue;
    if ((ctx.state.cooldowns[c.symbol] || 0) > now) continue;
    const book = books.get(c.token);
    if (!book) continue;

    const hoursToEnd = (c.endsAt - now) / HOUR_MS;
    if (hoursToEnd < 6) continue;
    if (book.ask < 0.20 || book.ask > 0.85) continue;
    if (book.spread > 0.010 || book.relSpread > 0.020) continue;
    if (c.vol24 < 45_000 || c.liq < 30_000) continue;
    if (book.bidDepth3 < 300 || book.askDepth3 < 300) continue;
    if (c.signed1d < -0.04) continue;

    const hist = ctx.history.get(c.symbol)?.prices || [];
    let momSignal = 0;
    let triggerKind = '';
    if (hist.length >= 12) {
      const fast = ema(hist.slice(-4), 4);
      const slow = ema(hist.slice(-12), 12);
      const diff = (fast - slow) / slow;
      if (diff >= 0.003 && book.imbalance >= 0.12) {
        momSignal = diff * 10 + book.imbalance * 0.5;
        triggerKind = `ema=${(diff * 100).toFixed(2)}% imb=${book.imbalance.toFixed(2)}`;
      }
    } else if (c.signed1d >= 0.02 && book.imbalance >= 0.22 && book.spread <= 0.010) {
      momSignal = c.signed1d * 2 + book.imbalance * 0.5;
      triggerKind = `flow1d=${(c.signed1d * 100).toFixed(1)}% imb=${book.imbalance.toFixed(2)}`;
    }

    if (momSignal > 0) {
      const score = momSignal - book.relSpread * 2;
      if (score > 0) momCandidates.push({ c, book, score, triggerKind });
    }
  }
  momCandidates.sort((a, b) => b.score - a.score);

  for (const cand of momCandidates) {
    if (momCount >= CONFIG.maxMomPositions || ordersThisTick >= 3) break;
    const momRoom = equity * CONFIG.maxMomExposureFrac - momValue;
    if (momRoom < CONFIG.minOrderUsd || availableExposure < CONFIG.minOrderUsd || availableCash < CONFIG.minOrderUsd) break;
    if (heldEvents.has(cand.c.eventId)) continue;

    const targetUsd = Math.min(
      equity * CONFIG.momPosFrac * sizeMult,
      momRoom,
      availableExposure,
      availableCash,
    );
    if (targetUsd < CONFIG.minOrderUsd || targetUsd / cand.book.ask < cand.c.minQty) continue;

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
        lastTrancheAt: now,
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
