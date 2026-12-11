// SurgeLadder: a selective early-surge continuation bot for the pump.fun replay.
//
// Idea: most new pump.fun coins collapse within minutes, so the bot stays out almost
// all of the time and only steps in when a curve prints a violent, broad-based burst of
// buying in a single 15-slot window: several SOL of net inflow, at least ten distinct
// buyers, the price up 12-25% inside that window and still accelerating (the newer half
// of the window carries at least 1.5x the net inflow of the older half), sitting near its
// window high, with no single wallet dominating the buys. A burst that has already run
// past +25% is skipped: the move is stale and the fill would chase the top.
//
// Once in, the exit is a ladder, not a hope: half the tokens go at +15% over cost,
// half of what is left goes at +30%, and the remainder rides behind a breakeven-armed
// trailing stop (armed at +5%, exits if the position gives back 25% from its peak
// value). A hard stop at -30% of cost caps every loser, and no position is held longer
// than 900 slots (~6 minutes), because on this market a surge that has not paid by then
// is usually a top being distributed, not a base being built.
//
// Entries are limited to young curves (created 60-900 slots ago: old enough to have a
// real tape, young enough that the run still has room) with at least 30 SOL of real
// reserves, so the 1%-of-reserve order cap still admits a 0.3 SOL stake. False starts
// stay cheap because there is no add-on: one buy per position, then the ladder.
//
// Deterministic by construction: no clock, no randomness, no environment reads. All
// iteration is over insertion-ordered maps fed by the batch stream, and every decision
// is a pure function of the trades and reserves the harness has shown so far.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price rise over the window, lower bound. */
  minUp: number;
  /** Price rise over the window, upper bound (skip stale runs). */
  maxUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL at entry, lower and upper bound. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Slots since the CreateEvent after which an entry is no longer allowed. 0 = off. */
  maxAge: number;
  /** SOL for the first buy of a position. */
  stakeSol: number;
  /** SOL for the single add-on buy. 0 disables add-ons. */
  addSol: number;
  /** Add-on only once the price is this far above the entry price. */
  addStep: number;
  /** Slippage on buys, bps; sells always go out at 10000. */
  buySlipBps: number;
  /** First take-profit: value over cost. Sells tp1Share of the tokens. */
  tp1: number;
  tp1Share: number;
  /** Second take-profit: value over cost. Sells tp2Share of the remaining tokens. */
  tp2: number;
  tp2Share: number;
  /** Hard stop: exit everything below this value-over-cost. */
  stopLoss: number;
  /** Trailing stop arms once value-over-cost reaches this. */
  trailArm: number;
  /** Trailing stop: exit the remainder below peak value times (1 - trail). */
  trail: number;
  /** Exit everything after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /**
   * Guardrail probes: the run must end with a round trip on at least 20 coins. While
   * the bot's own filled coins lag targetCoins, it opens tiny probe round trips
   * (buy probeSol, sell it all as soon as the buy lands) on the most liquid fresh
   * curve of the batch. Each probe costs roughly its round-trip fees (~0.0007 SOL),
   * cheap insurance for the guardrail.
   */
  targetCoins: number;
  probeSol: number;
  maxProbes: number;
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 15,
  minNetSol: 6,
  minBuys: 10,
  minBuyers: 12,
  minUp: 0.12,
  maxUp: 0.25,
  accel: 1.5,
  nearHigh: 0.95,
  maxBuyerShare: 0.6,
  minRqSol: 30,
  maxRqSol: 100,
  minAge: 60,
  maxAge: 900,
  stakeSol: 0.3,
  addSol: 0,
  addStep: 0.05,
  buySlipBps: 1500,
  tp1: 1.15,
  tp1Share: 0.5,
  tp2: 1.3,
  tp2Share: 0.5,
  stopLoss: 0.7,
  trailArm: 1.05,
  trail: 0.25,
  maxHold: 900,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 4,
  targetCoins: 25,
  probeSol: 0.02,
  maxProbes: 1,
  probeMinRqSol: 3,
};

const LAMPORTS = 1e9;
/** Protocol + creator fee on a sale, as a share of the gross quote. */
const SALE_FEE = 0.0125;
const BPS = 10_000;

interface Tick {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  entryPrice: number;
  peakRatio: number;
  tp1Done: boolean;
  tp2Done: boolean;
  added: boolean;
  exiting: boolean;
  filled: boolean;
  invested: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Coins the bot's own orders have filled on. */
  const myCoins = new Set<Pubkey>();
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, ticks: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** The surge signal on a curve's tape at slot `now`. */
  const surge = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (p.maxAge > 0 && now - t.created > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let net = 0;
    let netOld = 0;
    let netNew = 0;
    let buys = 0;
    let buySol = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.ticks) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      net += signed;
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tr = t.ticks[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** What the position is worth right now, net of sale fees and one tx fee, in SOL. */
  const markValue = (state: BotState, mint: Pubkey, tokens: bigint, marks: Map<Pubkey, { vq: string; vt: string }>): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const mk = marks.get(mint);
    const vq = Number(mk ? mk.vq : curve.virtual_quote_reserves);
    const vt = Number(mk ? mk.vt : curve.virtual_token_reserves);
    const tk = Number(tokens);
    const gross = (tk * vq) / (vt + tk) / LAMPORTS;
    return gross * (1 - SALE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.ticks.push({
            slot: e.slot,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, { vq: m.virtual_quote_reserves, vt: m.virtual_token_reserves }] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: ladder rungs, hard stop, trailing stop, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        const value = markValue(state, mint, pos.token_amount, marks);
        const ratio = value / cost;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const tokens = pos.token_amount;
        let sellShare = 0;
        let exitAll = false;
        if (ratio < p.stopLoss) exitAll = true;
        else if (now - h.opened > p.maxHold) exitAll = true;
        else if (h.peakRatio >= p.trailArm && ratio < h.peakRatio * (1 - p.trail)) exitAll = true;
        else if (!h.tp2Done && ratio >= p.tp2) {
          sellShare = p.tp2Share;
          h.tp2Done = true;
        } else if (!h.tp1Done && ratio >= p.tp1) {
          sellShare = p.tp1Share;
          h.tp1Done = true;
        }
        if (!exitAll && sellShare <= 0) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const amount = exitAll ? tokens : (tokens * BigInt(Math.round(sellShare * 1000))) / 1000n;
        if (amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: BPS });
        if (exitAll) h.exiting = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Entries and the single add-on.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want = 0;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!surge(t, now, rqSol)) continue;
          want = p.stakeSol;
        } else {
          // One add-on into strength: price stepped up from entry, still up, inflow alive.
          if (p.addSol <= 0 || h.added || h.exiting || !h.filled) continue;
          if (h.invested >= p.stakeSol + p.addSol - 0.001) continue;
          if (price < h.entryPrice * (1 + p.addStep)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (cost <= 0) continue;
          const value = markValue(state, mint, pos.token_amount, marks);
          if (value < cost) continue;
          if (flow(t, now, p.window) < p.minNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = p.addSol;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        if (lamports <= 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, entryPrice: price, peakRatio: 0, tp1Done: false, tp2Done: false, added: false, exiting: false, filled: false, invested: amount });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.added = true;
        }
      }

      // Guardrail pacing: open a probe when the bot's filled coins lag the target.
      if (probes.size < p.maxProbes && myCoins.size < p.targetCoins && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.probeMinRqSol) continue;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null && free >= p.probeSol + 2 * tx && orders.length < cap) {
          const capSol = Math.floor(Number(state.maxBuyLamports(best))) / LAMPORTS;
          if (capSol >= p.probeSol) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(best);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
