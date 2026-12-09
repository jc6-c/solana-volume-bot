// Manipulation / rug-setup detection. Catches coins that pass RugCheck's contract checks but show the
// fingerprints of a coordinated pump: bundled supply, bot micro-buys, equal-size coordinated sells,
// volume far beyond what the liquidity pool can support, and a bonding curve bought out in a few buys.

import { config } from "./config.js";
import { poolTrades, type PoolTrade } from "./gecko.js";
import { rugcheckFetch } from "./rugcheck.js";
import type { Pair } from "./sources.js";

export interface ManipulationFlag {
  kind: "bundled_supply" | "micro_buys" | "coordinated_sells" | "wash_volume" | "instant_bond";
  detail: string;
}

export interface ManipulationReport {
  flags: ManipulationFlag[];
  medianBuyUsd: number | null;
}

interface Holder {
  address: string;
  owner: string;
  pct: number;
}

interface FullReport {
  topHolders?: Holder[] | null;
  knownAccounts?: Record<string, { type?: string }> | null;
}

const fmt = (n: number) => (n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : `$${n.toFixed(0)}`);

/**
 * Largest group of values within `tolerance` of each other (e.g. 0.05 = max is ≤5% above min).
 * Values must be sorted ascending.
 */
function tightestCluster(sorted: number[], tolerance: number): number[] {
  let best: number[] = [];
  let lo = 0;
  for (let hi = 0; hi < sorted.length; hi++) {
    while (sorted[hi] > sorted[lo] * (1 + tolerance)) lo++;
    if (hi - lo + 1 > best.length) best = sorted.slice(lo, hi + 1);
  }
  return best;
}

/** Many top holders with near-identical balances = supply split across wallets controlled by one party. */
async function bundledSupply(mint: string): Promise<ManipulationFlag | null>
{
  let r: FullReport;
  try {
    const res = await rugcheckFetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`);
    if (!res.ok) return null;
    r = (await res.json()) as FullReport;
  } catch {
    return null;
  }
  // Skip pools, lockers and other labelled infrastructure accounts.
  const infra = new Set(
    Object.entries(r.knownAccounts ?? {})
      .filter(([, v]) => v.type === "AMM" || v.type === "LOCKER")
      .map(([k]) => k),
  );
  const pcts = (r.topHolders ?? [])
    .filter((h) => !infra.has(h.owner) && !infra.has(h.address) && h.pct >= 0.1)
    .map((h) => h.pct)
    .sort((a, b) => a - b);
  const cluster = tightestCluster(pcts, 0.05);
  if (cluster.length < config.bundleMinWallets) return null;
  const total = cluster.reduce((s, p) => s + p, 0);
  return {
    kind: "bundled_supply",
    detail: `${cluster.length} top holders each hold ~${cluster[0].toFixed(2)}–${cluster.at(-1)!.toFixed(2)}% (${total.toFixed(1)}% total)`,
  };
}

/** Lots of tiny buys = bots inflating the buy count (which also fakes a bullish buy ratio). */
function microBuys(buys: PoolTrade[]): ManipulationFlag | null {
  if (buys.length < 50) return null;
  const tiny = buys.filter((t) => Number(t.volume_in_usd) < config.microBuyUsd).length;
  const share = tiny / buys.length;
  if (share < config.microBuyShare) return null;
  return {
    kind: "micro_buys",
    detail: `${Math.round(share * 100)}% of recent buys are under $${config.microBuyUsd} (${tiny}/${buys.length}) — likely bot volume`,
  };
}

/**
 * Several different wallets dumping the same dollar amount within a few minutes = one party
 * unloading split bags. Requiring both (similar size AND close in time) avoids flagging busy
 * coins where some sells land near the same amount by chance.
 */
function coordinatedSells(sells: PoolTrade[]): ManipulationFlag | null {
  const windowMs = config.equalSellWindowSec * 1000;
  const list = sells
    .filter((t) => Number(t.volume_in_usd) >= 100)
    .map((t) => ({ usd: Number(t.volume_in_usd), wallet: t.tx_from_address, at: Date.parse(t.block_timestamp) }));

  let best: typeof list = [];
  for (const anchor of list) {
    // Sells within +3% of this size, in time order, then slide a time window across them.
    const similar = list.filter((s) => s.usd >= anchor.usd && s.usd <= anchor.usd * 1.03).sort((a, b) => a.at - b.at);
    let lo = 0;
    for (let hi = 0; hi < similar.length; hi++) {
      while (similar[hi].at - similar[lo].at > windowMs) lo++;
      const group = similar.slice(lo, hi + 1);
      const distinct = new Map(group.map((s) => [s.wallet, s]));
      if (distinct.size > best.length) best = [...distinct.values()];
    }
  }
  if (best.length < config.equalSellMin) return null;
  const sizes = best.map((s) => s.usd);
  const spanSec = Math.round((Math.max(...best.map((s) => s.at)) - Math.min(...best.map((s) => s.at))) / 1000);
  return {
    kind: "coordinated_sells",
    detail: `${best.length} different wallets sold nearly the same amount (${fmt(Math.min(...sizes))}–${fmt(Math.max(...sizes))}) within ${spanSec}s`,
  };
}

/**
 * Volume that turns the pool over many times an hour means a few wallets trading back and forth
 * (a fake chart). Established coins trade ~0-2x their liquidity per hour.
 */
function washVolume(pair: Pair): ManipulationFlag | null {
  const liq = pair.liquidity?.usd ?? 0;
  if (liq <= 0) return null;
  const ageHours = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 3_600_000 : 24;
  const perHour = (pair.volume.h1 ?? 0) / Math.max(0.25, Math.min(1, ageHours));
  const turnover = perHour / liq;
  if (turnover < config.maxLiqTurnover) return null;
  return {
    kind: "wash_volume",
    detail: `${fmt(perHour)}/h volume through a ${fmt(liq)} pool (${turnover.toFixed(0)}× liquidity per hour) — likely wash trading`,
  };
}

/**
 * Pump.fun coins normally fill their bonding curve over hundreds of buys. Filling it in a handful of
 * buys means the creator bought out the curve to skip straight to a PumpSwap pool.
 */
async function instantBond(mint: string): Promise<ManipulationFlag | null> {
  let pairs: Pair[];
  try {
    const res = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`);
    if (!res.ok) return null;
    pairs = (await res.json()) as Pair[];
  } catch {
    return null;
  }
  const curve = pairs.find((p) => p.dexId === "pumpfun");
  const migrated = pairs.some((p) => p.dexId !== "pumpfun");
  if (!curve || !migrated) return null;
  const buys = curve.txns?.h24?.buys ?? 0;
  const vol = curve.volume?.h24 ?? 0;
  if (buys === 0 || buys > config.instantBondMaxBuys || vol < 5_000) return null;
  return {
    kind: "instant_bond",
    detail: `pump.fun bonding curve filled in just ${buys} buy${buys > 1 ? "s" : ""} (${fmt(vol)}) — creator bought it out`,
  };
}

export async function checkManipulation(pair: Pair): Promise<ManipulationReport> {
  const mint = pair.baseToken.address;
  const [bundle, bond, trades] = await Promise.all([
    bundledSupply(mint),
    instantBond(mint),
    poolTrades(pair.pairAddress).catch((err) => {
      console.warn(`[manipulation] trades fetch failed for ${pair.baseToken.symbol}:`, (err as Error).message);
      return [] as PoolTrade[];
    }),
  ]);
  const buys = trades.filter((t) => t.to_token_address === mint);
  const sells = trades.filter((t) => t.from_token_address === mint);
  const sizes = buys.map((t) => Number(t.volume_in_usd)).sort((a, b) => a - b);

  const flags = [bundle, microBuys(buys), coordinatedSells(sells), washVolume(pair), bond].filter(
    (f): f is ManipulationFlag => !!f,
  );
  return { flags, medianBuyUsd: sizes.length ? sizes[Math.floor(sizes.length / 2)] : null };
}
