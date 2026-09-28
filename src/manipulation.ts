// Manipulation / rug-setup detection. Catches coins that pass RugCheck's contract checks but show the
// fingerprints of a coordinated pump: bundled supply, bot micro-buys, and equal-size coordinated sells.

import { config } from "./config.js";
import { poolTrades, type PoolTrade } from "./gecko.js";
import { rugcheckFetch } from "./rugcheck.js";
import type { Pair } from "./sources.js";

export interface ManipulationFlag {
  kind: "bundled_supply" | "micro_buys" | "coordinated_sells";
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

/** Several different wallets dumping the same dollar amount = one party unloading split bags. */
function coordinatedSells(sells: PoolTrade[]): ManipulationFlag | null {
  const bySize = sells
    .filter((t) => Number(t.volume_in_usd) >= 100)
    .map((t) => ({ usd: Number(t.volume_in_usd), wallet: t.tx_from_address }))
    .sort((a, b) => a.usd - b.usd);
  const cluster = tightestCluster(bySize.map((s) => s.usd), 0.03);
  if (cluster.length < config.equalSellMin) return null;
  const inCluster = bySize.filter((s) => s.usd >= cluster[0] && s.usd <= cluster.at(-1)!);
  const wallets = new Set(inCluster.map((s) => s.wallet)).size;
  if (wallets < config.equalSellMin) return null;
  return {
    kind: "coordinated_sells",
    detail: `${wallets} different wallets sold nearly the same amount (${fmt(cluster[0])}–${fmt(cluster.at(-1)!)})`,
  };
}

export async function checkManipulation(pair: Pair): Promise<ManipulationReport> {
  const mint = pair.baseToken.address;
  const [bundle, trades] = await Promise.all([
    bundledSupply(mint),
    poolTrades(pair.pairAddress).catch((err) => {
      console.warn(`[manipulation] trades fetch failed for ${pair.baseToken.symbol}:`, (err as Error).message);
      return [] as PoolTrade[];
    }),
  ]);
  const buys = trades.filter((t) => t.to_token_address === mint);
  const sells = trades.filter((t) => t.from_token_address === mint);
  const sizes = buys.map((t) => Number(t.volume_in_usd)).sort((a, b) => a - b);

  const flags = [bundle, microBuys(buys), coordinatedSells(sells)].filter((f): f is ManipulationFlag => !!f);
  return { flags, medianBuyUsd: sizes.length ? sizes[Math.floor(sizes.length / 2)] : null };
}
