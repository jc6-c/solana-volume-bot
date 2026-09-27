// Watchlist: tokens you pick. Checked for volume spikes every WATCH_CHECK_SEC and summarised every WATCH_REPORT_MIN.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.js";
import { computeSignal, type VolumeSignal } from "./signals.js";
import { fetchBestPairs, type Pair } from "./sources.js";

export interface WatchItem {
  mint: string;
  symbol: string;
  name: string;
  addedBy?: string;
  addedAt: number;
}

const items = new Map<string, WatchItem>();

function load() {
  try {
    for (const it of JSON.parse(readFileSync(config.watchlistFile, "utf8")) as WatchItem[]) items.set(it.mint, it);
    console.log(`[watchlist] loaded ${items.size} tokens from ${config.watchlistFile}`);
  } catch {
    // No file yet: start empty.
  }
}

function save() {
  mkdirSync(dirname(config.watchlistFile), { recursive: true });
  writeFileSync(config.watchlistFile, JSON.stringify([...items.values()], null, 2));
}

load();

export const watchlist = {
  list: () => [...items.values()],
  has: (mint: string) => items.has(mint),
  size: () => items.size,
  add(item: WatchItem) {
    items.set(item.mint, item);
    save();
  },
  remove(mint: string): WatchItem | undefined {
    const it = items.get(mint);
    if (it) {
      items.delete(mint);
      save();
    }
    return it;
  },
  /** Find an item by mint, or by ticker (case-insensitive, leading $ ignored). */
  find(query: string): WatchItem | undefined {
    const q = query.trim().replace(/^\$/, "").toLowerCase();
    return items.get(query.trim()) ?? [...items.values()].find((i) => i.symbol.replace(/^\$/, "").toLowerCase() === q);
  },
};

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Resolve a mint address or ticker to a token. Tickers aren't unique on Solana, so among exact
 * symbol matches pick the one with the highest market cap (the original, not copycats).
 */
export async function resolveToken(query: string): Promise<Pair | undefined> {
  const q = query.trim();
  if (MINT_RE.test(q)) return (await fetchBestPairs([q]))[0];

  const res = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q.replace(/^\$/, ""))}`);
  if (!res.ok) return undefined;
  const want = q.replace(/^\$/, "").toLowerCase();
  const pairs = ((await res.json()) as { pairs: Pair[] }).pairs.filter(
    (p) => p.chainId === "solana" && p.baseToken.symbol.replace(/^\$/, "").toLowerCase() === want,
  );
  pairs.sort((a, b) => (b.marketCap ?? b.fdv ?? 0) - (a.marketCap ?? a.fdv ?? 0));
  const mint = pairs[0]?.baseToken.address;
  // Re-fetch by mint so we get the token's most liquid pair, not whichever pair search returned.
  return mint ? (await fetchBestPairs([mint]))[0] : undefined;
}

export interface WatchStatus {
  item: WatchItem;
  pair?: Pair;
  signal?: VolumeSignal;
}

export async function watchStatuses(): Promise<WatchStatus[]> {
  const list = watchlist.list();
  if (!list.length) return [];
  const pairs = new Map((await fetchBestPairs(list.map((i) => i.mint))).map((p) => [p.baseToken.address, p]));
  return list.map((item) => {
    const pair = pairs.get(item.mint);
    return { item, pair, signal: pair ? computeSignal(pair) : undefined };
  });
}

/** A watched token is spiking when last-hour volume is well above its norm and big enough to matter. */
export function isWatchSpike(s: VolumeSignal): boolean {
  return s.spikeRatio >= config.watchSpikeRatio && s.volH1 >= config.watchMinVolumeH1Usd;
}
