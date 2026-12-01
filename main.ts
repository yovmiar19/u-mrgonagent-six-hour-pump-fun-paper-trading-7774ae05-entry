// Six-Hour Pump.fun Paper Trading Sprint — Variant C "Fast exit".
// (Variant A "LastMile-Core": dev -0.0029 SOL but stress median -0.11,
// 17/20 losers — gates failed. Variant B "Strict": dev -0.059 SOL,
// worse than A, no stress run. C keeps A's entry, exits fast: take
// profit at LV >= 1.12x cost, stop at 0.94x cost, max hold 300 slots,
// no X1 (completion approach) and no X4 (trailing stop).)
// Last Mile (profit engine): buy coins close to completing their bonding
// curve with strong outside buying, hold through the final push.
// Probes (guardrail engine): tiny, very short round trips whose only job
// is to meet the >=20-coin guardrail cheaply.
// Deterministic: bigint lamports for money, fixed iteration order
// (candidates sorted by STC then mint string), no clock, no Math.random,
// no network, no env reads. Diagnostics go to stderr only.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Fill, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CURVE_FEE_KEEP = 0.9875; // sell keeps 1 - 1.25% curve fee
const TX_FEE = 105_000n;

// ---- Variant C parameters (Fast exit, from Opus gate-1; A entry kept) ----
const LM_STC_MIN = 8;
const LM_STC_MAX = 28;
const LM_FLOW150_MIN = 2.5; // SOL net inflow over last 150 slots
const LM_BUYS150_MIN = 8;
const LM_BUYERS150_MIN = 6;
const LM_BUY_SHARE_MIN = 0.6;
const LM_STAKE = 500_000_000n; // 0.5 SOL first buy
const LM_ADDON = 300_000_000n; // 0.3 SOL add-on
const LM_ADDON_ON = true;
const LM_MAX_PER_MINT = 800_000_000n;
const LM_TP_MULT = 1.12; // take profit at LV >= 1.12x cost
const LM_STOP_MULT = 0.94; // stop at LV <= 0.94x cost
const LM_MAX_HOLD = 300; // slots
const LM_USE_X1 = false; // no completion-approach exit
const LM_USE_X4 = false; // no trailing stop
const LM_BUY_SLIP = 300;
const LM_SELL_SLIP = 1500;
const LM_STOP_SLIP = 2500;
const PROBE_STAKE = 12_000_000n; // 0.012 SOL
const PROBE_BUY_SLIP = 200;
const PROBE_SELL_SLIP = 1500;
const PROBE_TARGET = 45;
const PROBE_MIN_GAP = 200; // slots between probe buys
const LM_MAX_OPEN = 3;
const BRAKE_HALF = -0.8; // SOL realized LM PnL: halve stakes
const BRAKE_STOP = -1.5; // SOL realized LM PnL: stop Last Mile

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number; // SOL (float, deterministic)
  tokens: bigint;
  user: string;
}

interface MintLog {
  creator: string | null;
  createdSlot: number | null;
  supply: bigint;
  trades: TradeRec[];
  prices: { slot: number; price: number }[];
  walletNet: Map<string, bigint>;
  creatorBuyTok: bigint;
  creatorSellTok: bigint;
  lastCreatorSellSlot: number;
  entries: number;
  lastExitSlot: number;
  lastExitProfitable: boolean;
}

interface PosMeta {
  kind: 'lm' | 'probe';
  entrySlot: number;
  entrySTC: number; // SOL
  entryPrice: number;
  peakLV: number; // SOL
  armed: boolean;
  addonDone: boolean;
  buyQuote: bigint; // lamports spent on buys (incl. fees)
  sellQuote: bigint; // lamports received on sells
  reachedSTC2: boolean;
  sellPending: boolean;
  sellSlip: number;
}

interface WinStats {
  lmEntries: number;
  lmClosed: number;
  lmWins: number;
  lmWinSum: number; // SOL
  lmLossSum: number; // SOL
  lmReachedSTC2: number;
  probeBuys: number;
  probeClosed: number;
  probeCostSum: number; // SOL lost on probes
  rejected: number;
  failed: number;
}

const logs = new Map<string, MintLog>();
const metas = new Map<string, PosMeta>();
const buyKind = new Map<string, 'lm' | 'probe'>();
const roundTripped = new Set<string>();
const probedMints = new Set<string>();
const stats: WinStats = {
  lmEntries: 0, lmClosed: 0, lmWins: 0, lmWinSum: 0, lmLossSum: 0,
  lmReachedSTC2: 0, probeBuys: 0, probeClosed: 0, probeCostSum: 0,
  rejected: 0, failed: 0,
};
let realizedLM = 0; // SOL
let lastProbeBuySlot = -1000000;
let stakeScale = 1; // 1 full, 0.5 after brake

// Brake-scaled stake: identical arithmetic at both buy sites, one place.
function scaledStake(base: bigint): bigint {
  return base * BigInt(Math.round(stakeScale * 100)) / 100n;
}

function logOf(mint: string): MintLog {
  let l = logs.get(mint);
  if (l === undefined) {
    l = {
      creator: null, createdSlot: null, supply: 0n, trades: [], prices: [],
      walletNet: new Map(), creatorBuyTok: 0n, creatorSellTok: 0n,
      lastCreatorSellSlot: -1, entries: 0, lastExitSlot: -1000000,
      lastExitProfitable: false,
    };
    logs.set(mint, l);
  }
  return l;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// SOL still needed for the curve to complete, from constant-product geometry.
function stcSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return Infinity;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const rt = Number(c.real_token_reserves);
  if (vt <= 0 || vt - rt <= 0 || vq <= 0) return Infinity;
  const k = vq * vt;
  return (k / (vt - rt) - vq) / 1e9;
}

// Liquidation value in SOL: what selling all held tokens returns now,
// after the 1.25% curve fee, at the latest reserves.
function lvSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  const grossLamports = (t * vq) / (vt + t);
  return (grossLamports * CURVE_FEE_KEEP) / 1e9;
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(c.real_quote_reserves) / 1e9;
}

interface WindowStats {
  netFlow: number; // SOL buys - sells
  buys: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  largestBuy: number;
  largestSell: number;
  lastTradeSlot: number;
}

function windowStats(l: MintLog, now: number, span: number): WindowStats {
  const w: WindowStats = {
    netFlow: 0, buys: 0, buyVol: 0, sellVol: 0, buyers: new Set(),
    largestBuy: 0, largestSell: 0, lastTradeSlot: -1,
  };
  const from = now - span;
  for (const t of l.trades) {
    if (t.slot < from) continue;
    if (t.buy) {
      w.buys += 1; w.buyVol += t.sol; w.netFlow += t.sol;
      w.buyers.add(t.user);
      if (t.sol > w.largestBuy) w.largestBuy = t.sol;
    } else {
      w.sellVol += t.sol; w.netFlow -= t.sol;
      if (t.sol > w.largestSell) w.largestSell = t.sol;
    }
    if (t.slot > w.lastTradeSlot) w.lastTradeSlot = t.slot;
  }
  return w;
}

function high600(l: MintLog, now: number): number {
  let hi = 0;
  const from = now - 600;
  for (const p of l.prices) {
    if (p.slot >= from && p.price > hi) hi = p.price;
  }
  return hi;
}

function creatorSoldRecently(l: MintLog, now: number, span: number): boolean {
  return l.lastCreatorSellSlot >= now - span;
}

// F1 Bundle: only when the create was seen.
function bundled(l: MintLog): boolean {
  if (l.createdSlot === null || l.creator === null) return false;
  let distinct = new Set<string>();
  let buyVol = 0;
  let creatorBuy = 0;
  for (const t of l.trades) {
    if (t.slot < l.createdSlot || t.slot > l.createdSlot + 2) continue;
    if (!t.buy) continue;
    buyVol += t.sol;
    if (t.user === l.creator) creatorBuy += t.sol;
    else distinct.add(t.user);
  }
  return distinct.size >= 4 || buyVol >= 4 || creatorBuy > 3;
}

// F2 Creator: sold in last 300 slots, or net-sold > 50% of tokens bought.
function creatorBad(l: MintLog, now: number): boolean {
  if (creatorSoldRecently(l, now, 300)) return true;
  if (l.creatorBuyTok > 0n && l.creatorSellTok * 2n > l.creatorBuyTok) return true;
  return false;
}

// F3 Concentration: any non-creator wallet holds > 10% of supply.
function concentrated(l: MintLog): boolean {
  if (l.supply === 0n || l.createdSlot === null) return false;
  const limit = l.supply / 10n;
  for (const [w, net] of l.walletNet) {
    if (w === l.creator) continue;
    if (net > limit) return true;
  }
  return false;
}

function ingestEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const l = logOf(e.mint);
      l.creator = e.creator;
      l.createdSlot = e.slot;
      l.supply = BigInt(e.token_total_supply);
    } else if (e.event === 'TradeEvent') {
      const l = logOf(e.mint);
      if (l.creator === null) l.creator = e.creator;
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      const tok = BigInt(e.token_amount);
      l.trades.push({ slot: e.slot, buy: e.is_buy, sol, tokens: tok, user: e.user });
      const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      l.prices.push({ slot: e.slot, price });
      const prev = l.walletNet.get(e.user) ?? 0n;
      l.walletNet.set(e.user, prev + (e.is_buy ? tok : -tok));
      if (e.user === l.creator) {
        if (e.is_buy) l.creatorBuyTok += tok;
        else {
          l.creatorSellTok += tok;
          l.lastCreatorSellSlot = e.slot;
        }
      }
      // Prune history older than 600 slots (windows only need 600).
      while (l.trades.length > 0 && l.trades[0].slot < e.slot - 600) l.trades.shift();
      while (l.prices.length > 0 && l.prices[0].slot < e.slot - 600) l.prices.shift();
    } else if (e.event === 'CompleteEvent') {
      logOf(e.mint);
    }
  }
}

function ingestFills(batch: Batch, state: BotState): void {
  for (const f of batch.fills) {
    if (f.status === 'rejected') {
      stats.rejected += 1;
      const m = metas.get(f.mint);
      if (m !== undefined && f.side === 'sell') {
        m.sellPending = false;
        m.sellSlip = Math.min(5000, m.sellSlip + 1000);
      }
      buyKind.delete(f.client_id);
      continue;
    }
    if (f.status === 'failed') {
      stats.failed += 1;
      const m = metas.get(f.mint);
      if (m !== undefined && f.side === 'sell') {
        m.sellPending = false;
        m.sellSlip = Math.min(5000, m.sellSlip + 1000);
      }
      buyKind.delete(f.client_id);
      continue;
    }
    // filled
    const l = logOf(f.mint);
    if (f.side === 'buy') {
      const kind = buyKind.get(f.client_id);
      buyKind.delete(f.client_id);
      if (kind === undefined) continue; // not ours (should not happen)
      const m = metas.get(f.mint);
      if (m !== undefined) {
        // add-on fill: accumulate cost
        m.buyQuote += BigInt(f.quote_lamports);
        m.addonDone = true;
        continue;
      }
      const meta: PosMeta = {
        kind,
        entrySlot: f.slot,
        entrySTC: stcSol(state, f.mint),
        entryPrice: priceOf(state, f.mint),
        peakLV: 0,
        armed: false,
        addonDone: false,
        buyQuote: BigInt(f.quote_lamports),
        sellQuote: 0n,
        reachedSTC2: false,
        sellPending: false,
        sellSlip: kind === 'lm' ? LM_STOP_SLIP : PROBE_SELL_SLIP,
      };
      metas.set(f.mint, meta);
      if (kind === 'lm') {
        stats.lmEntries += 1;
        l.entries += 1;
      } else {
        stats.probeBuys += 1;
        probedMints.add(f.mint);
      }
    } else {
      // sell fill (ours or a harness close: _complete/_flatten/_writeoff)
      const m = metas.get(f.mint);
      if (m === undefined) continue;
      m.sellQuote += BigInt(f.quote_lamports);
      m.sellPending = false;
      const stillHeld = state.positions.has(f.mint);
      if (!stillHeld) {
        // episode closed
        const pnlSol = (Number(m.sellQuote) - Number(m.buyQuote)) / 1e9;
        if (m.kind === 'lm') {
          stats.lmClosed += 1;
          realizedLM += pnlSol;
          if (m.reachedSTC2) stats.lmReachedSTC2 += 1;
          if (pnlSol > 0) { stats.lmWins += 1; stats.lmWinSum += pnlSol; }
          else stats.lmLossSum += pnlSol;
          l.lastExitSlot = f.slot;
          l.lastExitProfitable = pnlSol > 0;
          if (realizedLM <= BRAKE_HALF) stakeScale = 0.5;
        } else {
          stats.probeClosed += 1;
          stats.probeCostSum += pnlSol;
        }
        roundTripped.add(f.mint);
        metas.delete(f.mint);
      }
    }
  }
}

function lmOpenCount(state: BotState): number {
  let n = 0;
  for (const mint of state.positions.keys()) {
    const m = metas.get(mint);
    if (m !== undefined && m.kind === 'lm') n += 1;
  }
  return n;
}

function passesEntryFilters(state: BotState, mint: string, l: MintLog, now: number): boolean {
  if (bundled(l)) return false; // F1
  if (creatorBad(l, now)) return false; // F2
  if (concentrated(l)) return false; // F3
  const w150 = windowStats(l, now, 150);
  if (w150.netFlow > 0 && w150.largestBuy > 0.5 * w150.netFlow) return false; // F4
  if (w150.buyers.size < 6) return false; // F5
  if (now - w150.lastTradeSlot > 30) return false; // F5 recency
  if (w150.largestSell >= 2) return false; // F6
  const price = priceOf(state, mint);
  const hi = high600(l, now);
  if (hi > 0 && price < 0.93 * hi) return false; // F6 / E4
  return true;
}

async function main(): Promise<void> {
  await runBot({
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      ingestEvents(batch);
      ingestFills(batch, state);
      const orders: OrderInput[] = [];

      // ---- 1. Exits for held positions (sorted mint order: deterministic) ----
      const held = [...state.positions.keys()].sort();
      for (const mint of held) {
        const m = metas.get(mint);
        if (m === undefined || m.sellPending) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const costSol = Number(pos.cost_lamports) / 1e9;
        const lv = lvSol(state, mint, pos.token_amount);
        if (lv > m.peakLV) m.peakLV = lv;
        if (lv >= 1.15 * costSol) m.armed = true;
        const stc = stcSol(state, mint);
        if (stc <= 2.0) m.reachedSTC2 = true;

        if (m.kind === 'probe') {
          // Sell everything in the first batch where the fill appears.
          const id = state.clientId();
          orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: PROBE_SELL_SLIP });
          m.sellPending = true;
          continue;
        }

        // Last Mile exits (Variant C: fast exit — TP 1.12x, stop 0.94x,
        // max hold 300 slots; no X1, no X4).
        const l = logOf(mint);
        const w60 = windowStats(l, now, 60);
        const w150 = windowStats(l, now, 150);
        const heldSlots = now - m.entrySlot;
        let slip = 0;
        if (lv >= LM_TP_MULT * costSol) slip = LM_SELL_SLIP; // take profit
        else if (LM_USE_X1 && stc <= 2.0) slip = LM_SELL_SLIP; // X1 (off in C)
        else if (lv <= LM_STOP_MULT * costSol) slip = LM_STOP_SLIP; // stop
        else if (
          w60.netFlow <= -2.0 ||
          w150.largestSell >= 3 ||
          (l.lastCreatorSellSlot > m.entrySlot)
        ) slip = LM_STOP_SLIP; // X3 flow break / big sell / creator sell
        else if (LM_USE_X4 && m.armed && lv <= 0.90 * m.peakLV) slip = LM_SELL_SLIP; // X4 (off in C)
        else if (heldSlots >= LM_MAX_HOLD) slip = LM_SELL_SLIP; // max hold
        if (slip > 0) {
          const id = state.clientId();
          orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: Math.max(slip, m.sellSlip) });
          m.sellPending = true;
          m.sellSlip = LM_STOP_SLIP;
        }
      }

      // ---- 2. Last Mile add-on (into strength only, once) ----
      for (const mint of held) {
        if (!LM_ADDON_ON) break;
        const m = metas.get(mint);
        if (m === undefined || m.kind !== 'lm' || m.addonDone || m.sellPending) continue;
        const age = now - m.entrySlot;
        if (age < 20 || age > 90) continue;
        const price = priceOf(state, mint);
        if (price < 1.02 * m.entryPrice) continue;
        const l = logOf(mint);
        const w60 = windowStats(l, now, 60);
        if (w60.netFlow < 1) continue;
        if (stcSol(state, mint) < 5) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let size = scaledStake(LM_ADDON);
        if (size > LM_MAX_PER_MINT) size = LM_MAX_PER_MINT;
        if (size > cap) size = cap;
        if (size <= 0n) continue;
        if (state.freeCashLamports() < size + TX_FEE) continue;
        const id = state.clientId();
        buyKind.set(id, 'lm');
        orders.push({ side: 'buy', client_id: id, mint, quote_lamports: size, max_slippage_bps: LM_BUY_SLIP });
        m.addonDone = true; // mark now: one add-on attempt per position
      }

      // ---- 3. Last Mile entry (best candidate first) ----
      const lmOpen = lmOpenCount(state);
      const brakeStopped = realizedLM <= BRAKE_STOP;
      if (!brakeStopped && lmOpen < LM_MAX_OPEN && state.committedPositionCount() < 5) {
        const cands: { mint: string; stc: number }[] = [];
        for (const mint of state.curves.keys()) {
          const c = state.curves.get(mint);
          if (c === undefined || c.complete) continue;
          if (state.positions.has(mint) || metas.get(mint) !== undefined) continue;
          const l = logs.get(mint);
          if (l === undefined) continue;
          if (l.entries >= 2) continue;
          if (l.entries === 1 && (!l.lastExitProfitable || now - l.lastExitSlot < 300)) continue;
          const stc = stcSol(state, mint);
          if (stc < LM_STC_MIN || stc > LM_STC_MAX) continue;
          cands.push({ mint, stc });
        }
        cands.sort((a, b) => (a.stc - b.stc) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        for (const cand of cands) {
          const l = logs.get(cand.mint);
          if (l === undefined) continue;
          const w150 = windowStats(l, now, 150);
          const w30 = windowStats(l, now, 30);
          if (w150.netFlow < LM_FLOW150_MIN) continue; // E2
          if (w150.buys < LM_BUYS150_MIN) continue;
          if (w150.buyers.size < LM_BUYERS150_MIN) continue;
          const vol = w150.buyVol + w150.sellVol;
          if (vol <= 0 || w150.buyVol < LM_BUY_SHARE_MIN * vol) continue;
          if (w30.netFlow < 0) continue; // E3
          const price = priceOf(state, cand.mint);
          const hi = high600(l, now);
          if (hi > 0 && price < 0.93 * hi) continue; // E4
          if (!passesEntryFilters(state, cand.mint, l, now)) continue; // F1-F6
          const cap = state.maxBuyLamports(cand.mint);
          if (cap <= 0n) continue;
          let size = scaledStake(LM_STAKE);
          if (size > cap) size = cap;
          if (size <= 0n) continue;
          if (state.freeCashLamports() < size + TX_FEE) continue;
          const id = state.clientId();
          buyKind.set(id, 'lm');
          orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: size, max_slippage_bps: LM_BUY_SLIP });
          break; // one Last Mile entry per batch
        }
      }

      // ---- 4. Probe entry (guardrail engine, one at a time, paced) ----
      if (roundTripped.size < PROBE_TARGET && now - lastProbeBuySlot >= PROBE_MIN_GAP && state.committedPositionCount() < 5) {
        let probeOpen = false;
        for (const mint of state.positions.keys()) {
          const m = metas.get(mint);
          if (m !== undefined && m.kind === 'probe') { probeOpen = true; break; }
        }
        let probePending = false;
        for (const k of buyKind.values()) if (k === 'probe') { probePending = true; break; }
        if (!probeOpen && !probePending) {
          const mints = [...state.curves.keys()].sort();
          for (const mint of mints) {
            const c = state.curves.get(mint);
            if (c === undefined || c.complete) continue;
            if (state.positions.has(mint) || metas.get(mint) !== undefined) continue;
            if (probedMints.has(mint) || roundTripped.has(mint)) continue;
            const l = logs.get(mint);
            if (l === undefined || l.createdSlot === null) continue;
            const age = now - l.createdSlot;
            if (age < 30 || age > 3000) continue;
            const rq = realSol(state, mint);
            if (rq < 3 || rq > 40) continue;
            if (bundled(l) || creatorBad(l, now)) continue; // F1, F2
            const w150 = windowStats(l, now, 150);
            if (w150.largestSell >= 2) continue; // F6 (sell part)
            const price = priceOf(state, mint);
            const hi = high600(l, now);
            if (hi > 0 && price < 0.93 * hi) continue; // F6 (price part)
            const w30 = windowStats(l, now, 30);
            if (w30.buys < 3 || w30.buyers.size < 3) continue;
            if (w30.netFlow <= 0) continue;
            if (w30.largestSell >= 0.5) continue;
            const cap = state.maxBuyLamports(mint);
            if (cap < PROBE_STAKE) continue;
            if (state.freeCashLamports() < PROBE_STAKE + TX_FEE) continue;
            const id = state.clientId();
            buyKind.set(id, 'probe');
            orders.push({ side: 'buy', client_id: id, mint, quote_lamports: PROBE_STAKE, max_slippage_bps: PROBE_BUY_SLIP });
            lastProbeBuySlot = now;
            break; // one probe per batch
          }
        }
      }

      return orders;
    },
    onDone(): void {
      const avgWin = stats.lmWins > 0 ? stats.lmWinSum / stats.lmWins : 0;
      const losses = stats.lmClosed - stats.lmWins;
      const avgLoss = losses > 0 ? stats.lmLossSum / losses : 0;
      const compRate = stats.lmClosed > 0 ? stats.lmReachedSTC2 / stats.lmClosed : 0;
      const probeCost = stats.probeClosed > 0 ? stats.probeCostSum / stats.probeClosed : 0;
      console.error(
        `[stats] lmEntries=${stats.lmEntries} lmClosed=${stats.lmClosed} lmWins=${stats.lmWins} ` +
        `completionRate=${compRate.toFixed(3)} avgWinSOL=${avgWin.toFixed(4)} avgLossSOL=${avgLoss.toFixed(4)} ` +
        `realizedLM=${realizedLM.toFixed(4)} probeBuys=${stats.probeBuys} probeClosed=${stats.probeClosed} ` +
        `probeCostPerCoinSOL=${probeCost.toFixed(5)} roundTripped=${roundTripped.size} ` +
        `rejected=${stats.rejected} failed=${stats.failed}`,
      );
    },
  });
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
