// Graduation-flow strategy: small, clean positions on curves whose buy flow is broad, persistent and
// pushing price up toward graduation, with tight exits. Deterministic: no clock, no randomness, and
// only insertion-ordered Maps/Sets are iterated.
import { LAMPORTS_PER_SOL } from './vendor/agentfun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey, TradeEventRecord } from './vendor/agentfun-bot.ts';

export const PARAMS = {
  // tapes
  tapeMaxAgeSlots: 650,
  // confirmation window
  confirmWindowSlots: 180,
  bucketSlots: 60,
  minBucketNetFlowSol: 0.5,
  minBucketDistinctBuyers: 2,
  maxTopBuyerShare: 0.65,
  minPriceRise: 0.03,
  // graduation projection
  graduationReserveSol: 85.00536,
  // main entry
  mainMinReserveSol: 60,
  mainMaxReserveSol: 83,
  mainMaxProjectionSlots: 2400,
  mainBuySol: 0.25,
  // scout entry
  scoutMinReserveSol: 25,
  scoutMaxReserveSol: 60,
  scoutMaxAgeSlots: 6000,
  scoutMaxProjectionSlots: 1800,
  scoutBuySol: 0.03,
  // top-up
  topUpMinValueRatio: 1.03,
  topUpTargetSol: 0.25,
  // marking
  sellFeeFactor: 0.9875,
  // exits
  exitSlippageBps: 10_000,
  stopLossRatio: 0.9,
  flowFadeWindowSlots: 30,
  flowFadeNetFlowSol: -0.5,
  stallMinAgeSlots: 90,
  stallWindowSlots: 90,
  trailingStopDrop: 0.08,
  maxHoldSlots: 900,
  // risk
  maxExposureSol: 1.4,
  buySlippageBps: 500,
  maxEntryAttemptsPerMint: 2,
  exitCooldownSlots: 900,
  // fallback probes
  probeTargetCoins: 24,
  probePaceSlots: 60_000,
  probeBuySol: 0.0101,
  probeMinReserveSol: 3,
  probeMaxReserveSol: 70,
  probeFlowWindowSlots: 30,
  probeMinNetInflowSol: 0.1,
};

export type Params = typeof PARAMS;

interface Tick {
  slot: number;
  /** Signed quote amount in SOL, positive for buys. */
  flow: number;
  price: number;
  reserveSol: number;
  user: Pubkey;
  isBuy: boolean;
}

interface Tape {
  born: number | null;
  ticks: Tick[];
}

interface MintMeta {
  attempts: number;
  lastExitSlot: number | null;
  /** Set while a position is open (slot of the first filled buy). */
  entrySlot: number | null;
  peakRatio: number;
  isProbe: boolean;
}

interface Confirmation {
  flows: number[];
  buyers: number[];
  projection: number;
}

type Leg = 'main' | 'scout' | 'topup' | 'probe' | 'exit';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const sol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const lamports = (amountSol: number): bigint => BigInt(Math.round(amountSol * LAMPORTS));

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const metas = new Map<Pubkey, MintMeta>();
  /** client_id -> leg kind of our own orders still unresolved. */
  const legs = new Map<string, Leg>();
  /** Distinct mints with a completed buy -> sell round trip. */
  const roundTrips = new Set<Pubkey>();
  let startSlot: number | null = null;

  const tape = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { born: null, ticks: [] };
      tapes.set(mint, t);
    }
    return t;
  };

  const meta = (mint: Pubkey): MintMeta => {
    let m = metas.get(mint);
    if (m === undefined) {
      m = { attempts: 0, lastExitSlot: null, entrySlot: null, peakRatio: 0, isProbe: false };
      metas.set(mint, m);
    }
    return m;
  };

  const pruneTicks = (t: Tape, now: number): void => {
    const cutoff = now - p.tapeMaxAgeSlots;
    let drop = 0;
    while (drop < t.ticks.length && t.ticks[drop].slot < cutoff) drop++;
    if (drop > 0) t.ticks.splice(0, drop);
  };

  const recordTrade = (e: TradeEventRecord): void => {
    const vt = BigInt(e.virtual_token_reserves);
    const t = tape(e.mint);
    const amount = sol(BigInt(e.quote_amount));
    t.ticks.push({
      slot: e.slot,
      flow: e.is_buy ? amount : -amount,
      price: vt > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vt) : 0,
      reserveSol: sol(BigInt(e.real_quote_reserves)),
      user: e.user,
      isBuy: e.is_buy,
    });
    pruneTicks(t, e.slot);
  };

  const netFlow = (mint: Pubkey, now: number, window: number): number => {
    const t = tapes.get(mint);
    if (t === undefined) return 0;
    let sum = 0;
    for (let i = t.ticks.length - 1; i >= 0 && t.ticks[i].slot > now - window; i--) sum += t.ticks[i].flow;
    return sum;
  };

  /** The three-bucket confirmation, or null when it fails. */
  const confirm = (mint: Pubkey, now: number, reserveSol: number): Confirmation | null => {
    const t = tapes.get(mint);
    if (t === undefined) return null;
    const start = now - p.confirmWindowSlots;
    const nBuckets = Math.floor(p.confirmWindowSlots / p.bucketSlots);
    const flows = new Array<number>(nBuckets).fill(0);
    const highs = new Array<number>(nBuckets).fill(-Infinity);
    const buyerSets: Set<Pubkey>[] = [];
    for (let b = 0; b < nBuckets; b++) buyerSets.push(new Set());
    const buyVolume = new Map<Pubkey, number>();
    let totalBuy = 0;
    let first: Tick | null = null;
    let last: Tick | null = null;
    for (const k of t.ticks) {
      if (k.slot <= start || k.slot > now) continue;
      const b = Math.min(nBuckets - 1, Math.floor((k.slot - start - 1) / p.bucketSlots));
      if (first === null) first = k;
      last = k;
      flows[b] += k.flow;
      if (k.price > highs[b]) highs[b] = k.price;
      if (k.isBuy) {
        buyerSets[b].add(k.user);
        buyVolume.set(k.user, (buyVolume.get(k.user) ?? 0) + k.flow);
        totalBuy += k.flow;
      }
    }
    if (first === null || last === null || totalBuy <= 0) return null;
    const buyers = buyerSets.map((s) => s.size);
    for (let b = 0; b < nBuckets; b++) {
      if (flows[b] < p.minBucketNetFlowSol || buyers[b] < p.minBucketDistinctBuyers) return null;
      if (b > 0 && !(highs[b] > highs[b - 1])) return null;
    }
    let top = 0;
    for (const v of buyVolume.values()) if (v > top) top = v;
    if (top / totalBuy > p.maxTopBuyerShare) return null;
    if (last.price < first.price * (1 + p.minPriceRise)) return null;
    const growth = reserveSol - first.reserveSol;
    const projection = growth > 0 ? ((p.graduationReserveSol - reserveSol) * p.confirmWindowSlots) / growth : Infinity;
    return { flows, buyers, projection };
  };

  /** Liquidation value in SOL of `tokens` on the mint's curve, net of the sell fee and the tx fee. */
  const markedValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    const denom = c.virtual_token_reserves + tokens;
    const out = denom > 0n ? (tokens * c.virtual_quote_reserves) / denom : 0n;
    const capped = out < c.real_quote_reserves ? out : c.real_quote_reserves;
    return (Number(capped) / LAMPORTS) * p.sellFeeFactor - sol(state.txFeeLamports());
  };

  /** Fold fills into per-mint bookkeeping (entries, exits, round trips). */
  const applyFills = (state: BotState, batch: Batch, pendingMints: Set<Pubkey>): void => {
    for (const f of batch.fills) {
      const leg = legs.get(f.client_id);
      legs.delete(f.client_id);
      const m = meta(f.mint);
      if (f.side === 'buy') {
        if (f.status === 'filled' && m.entrySlot === null) {
          m.entrySlot = f.slot;
          m.peakRatio = 0;
          m.isProbe = leg === 'probe';
        }
      } else if (f.status === 'filled' && !state.positions.has(f.mint) && m.entrySlot !== null) {
        roundTrips.add(f.mint);
        m.entrySlot = null;
        m.isProbe = false;
        m.lastExitSlot = f.slot;
      }
    }
    // Positions that vanished without a sell fill we saw (defensive): close the books on them.
    for (const [mint, m] of metas) {
      if (m.entrySlot !== null && !state.positions.has(mint) && !pendingMints.has(mint)) {
        m.entrySlot = null;
        m.isProbe = false;
        m.lastExitSlot = state.slot;
      }
    }
  };

  /** Mints with any order in flight; built once per batch since pending can't change inside onBatch. */
  const pendingMintSet = (state: BotState): Set<Pubkey> => {
    const s = new Set<Pubkey>();
    for (const po of state.pending.values()) s.add(po.order.mint);
    return s;
  };

  const exitReason = (state: BotState, mint: Pubkey, m: MintMeta, value: number, cost: number): string | null => {
    if (m.isProbe) return 'probe';
    const ratio = cost > 0 ? value / cost : 0;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const age = m.entrySlot === null ? 0 : state.slot - m.entrySlot;
    if (ratio < p.stopLossRatio) return 'stop';
    if (netFlow(mint, state.slot, p.flowFadeWindowSlots) < p.flowFadeNetFlowSol) return 'fade';
    if (age > p.stallMinAgeSlots && netFlow(mint, state.slot, p.stallWindowSlots) <= 0) return 'stall';
    if (ratio < m.peakRatio * (1 - p.trailingStopDrop)) return 'trail';
    if (age >= p.maxHoldSlots) return 'maxhold';
    return null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (startSlot === null) startSlot = state.slot;
      const now = state.slot;
      const caps = state.hello.caps;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      const pendingMints = pendingMintSet(state);
      applyFills(state, batch, pendingMints);

      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') tape(e.mint).born = e.slot;
        else if (e.event === 'TradeEvent') {
          recordTrade(e);
          touched.add(e.mint);
        }
      }
      // Periodic sweep so idle tapes don't keep stale ticks forever.
      if (now % p.tapeMaxAgeSlots === 0) {
        for (const [mint, t] of tapes) {
          pruneTicks(t, now);
          if (t.ticks.length === 0 && (t.born === null || now - t.born > p.scoutMaxAgeSlots)) tapes.delete(mint);
        }
      }

      const send = (o: OrderInput, leg: Leg): boolean => {
        if (orders.length >= caps.max_orders_per_batch) return false;
        const client_id = state.clientId();
        legs.set(client_id, leg);
        orders.push({ ...o, client_id });
        return true;
      };

      // ---- exits
      for (const [mint, h] of state.positions) {
        if (pendingMints.has(mint)) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        const m = meta(mint);
        if (m.entrySlot === null) m.entrySlot = now;
        const reason = exitReason(state, mint, m, markedValue(state, mint, h.token_amount), sol(h.cost_lamports));
        if (reason !== null) {
          send({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.exitSlippageBps }, 'exit');
        }
      }

      // ---- budget for new buys
      let exposure = 0n;
      for (const h of state.positions.values()) exposure += h.cost_lamports;
      for (const po of state.pending.values()) if (po.order.side === 'buy') exposure += BigInt(po.order.quote_lamports);
      let freeCash = state.freeCashLamports() - BigInt(orders.length) * txFee;
      let openCount = state.committedPositionCount();
      const maxExposure = lamports(p.maxExposureSol);
      const busy = new Set<Pubkey>();
      for (const o of orders) busy.add(o.mint);

      const tryBuy = (mint: Pubkey, amount: bigint, leg: Leg, opensPosition: boolean): boolean => {
        if (amount <= 0n || busy.has(mint)) return false;
        if (exposure + amount > maxExposure) return false;
        if (freeCash < amount + txFee) return false;
        if (amount > state.maxBuyLamports(mint)) return false;
        if (opensPosition && openCount >= caps.max_open_positions) return false;
        if (!send({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps }, leg)) return false;
        busy.add(mint);
        exposure += amount;
        freeCash -= amount + txFee;
        if (opensPosition) openCount++;
        meta(mint).attempts++;
        return true;
      };

      const eligible = (mint: Pubkey): boolean => {
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) return false;
        const m = meta(mint);
        if (m.attempts >= p.maxEntryAttemptsPerMint) return false;
        if (m.lastExitSlot !== null && now - m.lastExitSlot < p.exitCooldownSlots) return false;
        return !pendingMints.has(mint);
      };

      // ---- signal entries and top-ups (touched mints only: signals move with new flow)
      for (const mint of touched) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (!eligible(mint)) continue;
        const c = state.curves.get(mint)!;
        const reserve = sol(c.real_quote_reserves);
        const held = state.positions.get(mint);
        const m = meta(mint);
        const isMain = reserve >= p.mainMinReserveSol && reserve <= p.mainMaxReserveSol;
        const isScout = reserve >= p.scoutMinReserveSol && reserve < p.scoutMaxReserveSol;
        if (!isMain && !isScout) continue;
        const conf = confirm(mint, now, reserve);
        if (conf === null) continue;
        const last = conf.flows.length - 1;
        const mainSignal = isMain && conf.flows[last] >= conf.flows[last - 1] && conf.projection < p.mainMaxProjectionSlots;
        if (held !== undefined) {
          if (!mainSignal || m.isProbe) continue;
          const cost = sol(held.cost_lamports);
          if (markedValue(state, mint, held.token_amount) < cost * p.topUpMinValueRatio) continue;
          const topUp = lamports(p.topUpTargetSol) - held.cost_lamports;
          if (topUp > txFee) tryBuy(mint, topUp, 'topup', false);
          continue;
        }
        if (mainSignal) {
          tryBuy(mint, lamports(p.mainBuySol), 'main', true);
          continue;
        }
        const born = tapes.get(mint)?.born ?? null;
        const scoutSignal =
          isScout &&
          born !== null &&
          now - born < p.scoutMaxAgeSlots &&
          conf.buyers[last] > conf.buyers[0] &&
          conf.projection < p.scoutMaxProjectionSlots;
        if (scoutSignal) tryBuy(mint, lamports(p.scoutBuySol), 'scout', true);
      }

      // ---- fallback probes, paced toward probeTargetCoins round trips
      const elapsed = Math.min(now - startSlot, p.probePaceSlots);
      const target = (p.probeTargetCoins * elapsed) / p.probePaceSlots;
      let inFlight = 0;
      for (const m of metas.values()) if (m.isProbe) inFlight++;
      for (const leg of legs.values()) if (leg === 'probe') inFlight++;
      if (roundTrips.size + inFlight < target) {
        for (const mint of touched) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (roundTrips.has(mint) || state.positions.has(mint) || !eligible(mint)) continue;
          const reserve = sol(state.curves.get(mint)!.real_quote_reserves);
          if (reserve < p.probeMinReserveSol || reserve > p.probeMaxReserveSol) continue;
          if (netFlow(mint, now, p.probeFlowWindowSlots) < p.probeMinNetInflowSol) continue;
          if (tryBuy(mint, lamports(p.probeBuySol), 'probe', true)) break;
        }
      }

      return orders;
    },
  };
}
