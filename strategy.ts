// Pump.fun 6h paper sprint — probe-led dip-proof rider (Dec 15 round).
//
// Why this shape: on the house dev tape most curve completions are
// bundled into the create slot, so a bot whose orders fill two slots
// after the decision can never touch them. The completions that are
// reachable almost all share a biography — price fell hard (to 80% of
// peak or lower), buyers came back, price recovered to 95% of peak,
// and only then did reserves run toward the ~48 SOL completion zone.
// Curves that rise in a straight line and then cliff-dump are the
// mirror image and the main way momentum entries lose. So the book
// is led by cheap probes that only open on the dip-and-recover shape
// at low reserves, and size is earned in stages as reserves prove
// the run: toward 11.5 SOL once reserves cross 28 SOL (the harness
// 1%-of-reserves order cap paces the fills). Direct entries at high
// reserves were measured toxic in earlier rounds of this family —
// they pay cliff-dump prices without the probe's cheap basis.
//
// A second sleeve scalps brand-new curves with genuine outside
// demand (modest creator buy in the first slots, at least five
// non-creator buyers, creator has not sold). If such a position
// reaches 28 SOL of reserves while still at or above cost it
// graduates into the probe book and rides the completion run under
// probe banking/exit rules instead of taking the scalp exit.
//
// A 0.02 SOL breadth sleeve keeps twenty-plus coins with completed
// round trips so the guardrail stays satisfied. Deterministic: no
// clock, no randomness, sorted iteration wherever order matters.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_ORDER = 10_000_000n; // 0.01 SOL harness minimum

const P = {
  // dip-proof gate (probe book)
  dipCeiling: 0.8, // deepest print must be <= 80% of peak price
  recovery: 0.95, // price back to >= 95% of peak
  flowWindow: 100, // slots of buy flow examined
  flowMinSol: 0.3, // half the old rider gate; probes are cheap
  flowMinBuyers: 2,
  creatorBuyCap: 4.0, // creator who loaded >4 SOL disqualifies
  probeRqLo: 4,
  probeRqHi: 32, // exclusive
  probeStake: 0.3,
  loadAtRq: 28, // staged load trigger (reserves, SOL)
  loadTarget: 11.5, // staged load size (SOL of cost)
  probeMax: 1,
  probeMaxHold: 2500,
  // banking + exits (probe book)
  bank1Mult: 1.5,
  bank1Frac: 0.1,
  bank2Mult: 1.8,
  bank2Frac: 0.5,
  stallZoneRq: 72,
  stallBankAfter: 140,
  markStop: 0.85, // mark <= 0.85x average cost exits
  entryRqFloor: 0.85, // reserves < 85% of entry reserves exits
  peakRqTrail: 0.7, // reserves < 70% of position peak exits
  stallLimit: 150, // slots without a new reserve peak exits
  // early-flow scalp sleeve
  earlyAgeCap: 6,
  earlyCreatorMin: 0.25,
  earlyCreatorMax: 1.9,
  earlyRqLo: 3,
  earlyRqHi: 50,
  earlyTrades: 4,
  earlyBuyers: 5,
  earlyCap: 3.6,
  earlyTp: 1.08,
  earlySl: 0.75,
  earlyMaxHold: 300,
  earlyMax: 1,
  graduateRq: 28,
  graduateMark: 0.95,
  // breadth sleeve (guardrail)
  breadthStake: 0.02,
  breadthGoal: 24,
  breadthRqLo: 2,
  breadthBuyers: 3,
  breadthMaxHold: 60,
  breadthTp: 1.1,
  breadthSl: 0.9,
  // book-wide
  positionCap: 5,
  reentryCooldown: 300,
  entryCap: 3,
  buySlipBps: 3000,
  sellSlipBps: 9000,
};

type Book = 'probe' | 'early' | 'breadth';

interface Tick {
  slot: number;
  sol: number;
  actor: string;
  isBuy: boolean;
}

interface Coin {
  mint: string;
  bornSlot: number | null;
  creator: string | null;
  reserves: number;
  px: number;
  peakPx: number;
  deepestDip: number; // min px/peakPx seen (1 = never dipped)
  buyers: Set<string>;
  outsideBuyers: Set<string>;
  trades: number;
  creatorBought: number;
  creatorEarlyBought: number;
  creatorLastSell: number;
  ticks: Tick[];
  completed: boolean;
  seenCreate: boolean;
  troughSlot: number;
  recoveredSlot: number;
  rqHist: {slot:number;rq:number}[];
}

interface Note {
  book: Book;
  openedAt: number;
  openedRq: number;
  bestRq: number;
  bestRqAt: number;
  banked1: boolean;
  banked2: boolean;
  bankedStall: boolean;
  bankedZone: number;
}

const solOf = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const lamportsOf = (sol: number): bigint => BigInt(Math.round(sol * LAMPORTS));

export class SprintStrategy {
  private coins = new Map<string, Coin>();
  private notes = new Map<string, Note>();
  private intent = new Map<string, Book>(); // client_id -> book for buys
  private boughtSol = new Map<string, number>(); // mint -> filled buy SOL
  private soldOnce = new Set<string>();
  private entries = new Map<string, number>(); // closed entries per mint
  private lastExit = new Map<string, number>();

  private coin(mint: string): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, bornSlot: null, creator: null, reserves: 0, px: 0, peakPx: 0,
        deepestDip: 1, buyers: new Set(), outsideBuyers: new Set(), trades: 0,
        creatorBought: 0, creatorEarlyBought: 0, creatorLastSell: -1_000_000_000,
        ticks: [], completed: false, seenCreate: false, troughSlot: -1, recoveredSlot: -1, rqHist: [],
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  // Fold one batch of tape events and our own fills into state.
  // Returns the mints the tape touched (entry candidates).
  private absorb(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = this.coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.bornSlot = e.slot;
        c.creator = e.creator;
        c.seenCreate = true;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.px = vt > 0 ? vq / vt : 0;
        c.peakPx = c.px;
      } else if (e.event === 'TradeEvent') {
        const sol = solOf(BigInt(e.quote_amount));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.reserves = solOf(BigInt(e.real_quote_reserves));
        if (vt > 0) c.px = vq / vt;
        if (c.px > c.peakPx) c.peakPx = c.px;
        if (c.peakPx > 0) {
          const ratio = c.px / c.peakPx;
          if (ratio < c.deepestDip) { c.deepestDip = ratio; c.troughSlot = e.slot; c.recoveredSlot = -1; }
          if (c.deepestDip <= 0.8 && c.recoveredSlot < 0 && ratio >= 0.95) c.recoveredSlot = e.slot;
        }
        c.rqHist.push({slot:e.slot, rq:c.reserves});
        if (c.rqHist.length > 600) c.rqHist.splice(0, c.rqHist.length - 300);
        c.trades += 1;
        if (e.is_buy) {
          c.buyers.add(e.user);
          if (e.user === c.creator) {
            c.creatorBought += sol;
            if (c.bornSlot !== null && e.slot - c.bornSlot <= 6) {
              c.creatorEarlyBought += sol;
            }
          } else {
            c.outsideBuyers.add(e.user);
          }
        } else if (e.user === c.creator) {
          c.creatorLastSell = e.slot;
        }
        c.ticks.push({ slot: e.slot, sol, actor: e.user, isBuy: e.is_buy });
        if (c.ticks.length > 4000) c.ticks.splice(0, c.ticks.length - 2000);
      } else {
        c.completed = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        this.boughtSol.set(f.mint, (this.boughtSol.get(f.mint) ?? 0) + solOf(BigInt(f.quote_lamports)));
        if (!this.notes.has(f.mint)) {
          const c = this.coin(f.mint);
          this.notes.set(f.mint, {
            book: this.intent.get(f.client_id) ?? 'breadth',
            openedAt: state.slot, openedRq: c.reserves,
            bestRq: c.reserves, bestRqAt: state.slot,
            banked1: false, banked2: false, bankedStall: false, bankedZone: 0,
          });
        }
      } else {
        this.soldOnce.add(f.mint);
      }
    }
    // A noted position that no longer exists was closed (our exit,
    // completion payout, or end-of-tape flatten): record the exit so
    // cooldown / entry-cap rules can see it.
    for (const mint of [...this.notes.keys()]) {
      if (!state.positions.has(mint)) {
        this.notes.delete(mint);
        this.entries.set(mint, (this.entries.get(mint) ?? 0) + 1);
        this.lastExit.set(mint, state.slot);
      }
    }
    return touched;
  }

  // Buy flow inside the lookback window, scanned newest-first.
  private recentFlow(c: Coin, slot: number): { sol: number; buyers: number } {
    let sol = 0;
    const seen = new Set<string>();
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i];
      if (t.slot < slot - P.flowWindow) break;
      if (t.isBuy) {
        sol += t.sol;
        seen.add(t.actor);
      }
    }
    return { sol, buyers: seen.size };
  }


  private rqVel(c: Coin, slot: number, win: number): number {
    let old: number | null = null;
    for (let i = c.rqHist.length - 1; i >= 0; i--) {
      if (c.rqHist[i].slot <= slot - win) { old = c.rqHist[i].rq; break; }
    }
    return old === null ? 0 : c.reserves - old;
  }
  private dynTarget(c: Coin, mark: number): number {
    const dip = c.deepestDip;
    const recDur = (c.recoveredSlot >= 0 && c.troughSlot >= 0) ? c.recoveredSlot - c.troughSlot : -1;
    switch ('zonesmall') {
      case 'dipbig': return Math.max(8, Math.min(15, 11.5 + (0.8 - dip) * 12));
      case 'dipguard': return Math.max(7, Math.min(13, 13 - (0.8 - dip) * 15));
      case 'recfast': return recDur < 0 ? 11.5 : recDur <= 50 ? 14 : recDur <= 150 ? 11.5 : 8.5;
      case 'markload': return mark >= 1.3 ? 14.5 : mark >= 1.1 ? 12.5 : mark >= 0.95 ? 11.5 : 8;
      case 'cheapload': return mark <= 1.0 ? 14 : mark <= 1.3 ? 11.5 : 9;
      case 'loadgatevel': return 12.5;
      default: return P.loadTarget;
    }
  }
  private probeReady(c: Coin, slot: number): boolean {
    if (c.reserves < P.probeRqLo || c.reserves >= P.probeRqHi) return false;
    if (c.deepestDip > P.dipCeiling) return false;
    if (c.px < P.recovery * c.peakPx) return false;
    if (c.creatorBought > P.creatorBuyCap) return false;
    const f = this.recentFlow(c, slot);
    return f.sol >= P.flowMinSol && f.buyers >= P.flowMinBuyers;
  }

  private earlyReady(c: Coin, slot: number): boolean {
    if (c.bornSlot === null || slot - c.bornSlot > P.earlyAgeCap) return false;
    if (c.creatorEarlyBought < P.earlyCreatorMin || c.creatorEarlyBought > P.earlyCreatorMax) return false;
    if (c.reserves < P.earlyRqLo || c.reserves > P.earlyRqHi) return false;
    if (c.trades < P.earlyTrades || c.outsideBuyers.size < P.earlyBuyers) return false;
    if (c.creatorLastSell >= c.bornSlot) return false;
    if ((this.entries.get(c.mint) ?? 0) >= 1) return false;
    return true;
  }

  // Coins with a completed round trip of at least 0.01 SOL (guardrail).
  private breadthDone(): number {
    let n = 0;
    for (const [mint, sol] of this.boughtSol) {
      if (sol >= 0.01 && this.soldOnce.has(mint)) n += 1;
    }
    return n;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    let freeCash = state.freeCashLamports();

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);

    const buy = (mint: string, wantSol: number, book: Book): boolean => {
      if (orders.length >= 16) return false;
      let amt = lamportsOf(wantSol);
      const cap = state.maxBuyLamports(mint);
      if (amt > cap) amt = cap;
      if (amt > freeCash) amt = freeCash;
      if (amt < MIN_ORDER) return false;
      const id = state.clientId();
      this.intent.set(id, book);
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlipBps, client_id: id });
      freeCash -= amt;
      committed.add(mint);
      return true;
    };

    const sell = (mint: string, frac: number): boolean => {
      if (orders.length >= 16 || pendingSell.has(mint)) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return false;
      let tokens = frac >= 0.999
        ? pos.token_amount
        : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (tokens <= 0n) tokens = pos.token_amount;
      orders.push({
        side: 'sell', mint, token_amount: tokens,
        max_slippage_bps: P.sellSlipBps, client_id: state.clientId(),
      });
      pendingSell.add(mint);
      return true;
    };

    // ---- manage open positions, sorted for determinism
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const pos = state.positions.get(mint)!;
      const c = this.coin(mint);
      const n = this.notes.get(mint);
      if (!n) continue;
      if (c.reserves > n.bestRq) {
        n.bestRq = c.reserves;
        n.bestRqAt = slot;
      }
      const costSol = solOf(pos.cost_lamports);
      const avgCost = pos.token_amount > 0n
        ? Number(pos.cost_lamports) / Number(pos.token_amount)
        : 0;
      const mark = avgCost > 0 && c.px > 0 ? c.px / avgCost : 1;
      const age = slot - n.openedAt;

      // Graduation: a proven early position joins the probe book.
      if (n.book === 'early' && c.reserves >= P.graduateRq && mark >= P.graduateMark) {
        n.book = 'probe';
      }
      if (n.book === 'early') {
        if (mark >= P.earlyTp || mark <= P.earlySl || age >= P.earlyMaxHold
            || c.creatorLastSell >= n.openedAt) {
          sell(mint, 1);
        } else if (costSol < P.earlyCap && !pendingBuy.has(mint)) {
          buy(mint, P.earlyCap - costSol, 'early');
        }
        continue;
      }
      if (n.book === 'breadth') {
        if (mark >= P.breadthTp || mark <= P.breadthSl || age >= P.breadthMaxHold) {
          sell(mint, 1);
        }
        continue;
      }
      // probe exits: weak mark, reserves through entry/peak floors,
      // long stall, or maximum hold.
      const exitNow =
        mark <= P.markStop ||
        c.reserves < P.entryRqFloor * n.openedRq ||
        c.reserves < P.peakRqTrail * n.bestRq ||
        slot - n.bestRqAt >= P.stallLimit ||
        age >= P.probeMaxHold;
      if (exitNow) {
        sell(mint, 1);
        continue;
      }
      if (n.bankedZone === 0 && c.reserves >= 50) { if (sell(mint, 0.15)) n.bankedZone = 1; }
      else if (n.bankedZone === 1 && c.reserves >= 65) { if (sell(mint, 0.2)) n.bankedZone = 2; }
      else if (n.bankedZone === 2 && c.reserves >= 80) { if (sell(mint, 0.33)) n.bankedZone = 3; }
      // Bank slices on the way up; a half-bank if the position stalls
      // high in the completion zone (rug insurance).
      if (!n.banked1 && mark >= P.bank1Mult) {
        if (sell(mint, P.bank1Frac)) n.banked1 = true;
      } else if (n.banked1 && !n.banked2 && mark >= P.bank2Mult) {
        if (sell(mint, P.bank2Frac)) n.banked2 = true;
      } else if (!n.bankedStall && c.reserves >= P.stallZoneRq
          && slot - n.bestRqAt >= P.stallBankAfter) {
        if (sell(mint, 0.5)) n.bankedStall = true;
      }
      // Staged load once reserves prove the run.
      const dynT = this.dynTarget(c, mark);
      if (!pendingBuy.has(mint) && !pendingSell.has(mint)
          && c.reserves >= P.loadAtRq && costSol < dynT) {
        buy(mint, dynT - costSol, 'probe');
      }
    }

    // ---- new entries over touched mints, sorted for determinism
    let nProbe = 0;
    let nEarly = 0;
    let nBreadth = 0;
    for (const n of this.notes.values()) {
      if (n.book === 'probe') nProbe += 1;
      else if (n.book === 'early') nEarly += 1;
      else nBreadth += 1;
    }
    let breadthRoom = this.breadthDone() + nBreadth < P.breadthGoal;
    for (const mint of [...touched].sort()) {
      if (orders.length >= 16) break;
      const c = this.coin(mint);
      if (!c.seenCreate || c.completed) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if ((this.entries.get(mint) ?? 0) >= P.entryCap) continue;
      if (slot - (this.lastExit.get(mint) ?? -1_000_000_000) < P.reentryCooldown) continue;
      if (committed.size >= P.positionCap) continue;
      let placed = false;
      if (nProbe < P.probeMax && this.probeReady(c, slot)) {
        placed = buy(mint, P.probeStake, 'probe');
        if (placed) nProbe += 1;
      }
      if (!placed && nEarly < P.earlyMax && this.earlyReady(c, slot)) {
        placed = buy(mint, P.earlyCap, 'early');
        if (placed) nEarly += 1;
      }
      if (!placed && breadthRoom && c.reserves >= P.breadthRqLo
          && c.buyers.size >= P.breadthBuyers
          && (this.boughtSol.get(mint) ?? 0) < 0.01) {
        placed = buy(mint, P.breadthStake, 'breadth');
        if (placed) breadthRoom = this.breadthDone() + nBreadth + 1 < P.breadthGoal;
      }
    }
    return orders;
  }
}
