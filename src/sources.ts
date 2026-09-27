// Market data from free public APIs: GeckoTerminal (discovery) and DexScreener (discovery + pair stats).

import { geckoJson } from "./gecko.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export interface Pair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  txns: Record<"m5" | "h1" | "h6" | "h24", { buys: number; sells: number }>;
  volume: Partial<Record<"m5" | "h1" | "h6" | "h24", number>>;
  priceChange?: Partial<Record<"m5" | "h1" | "h6" | "h24", number>>;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    imageUrl?: string;
    websites?: { url: string; label?: string }[];
    socials?: { url: string; type: string }[];
  };
}

/** Free-text descriptions from DexScreener token profiles, keyed by mint. */
export const profileDescriptions = new Map<string, string>();

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}`);
  return (await res.json()) as T;
}

function mintFromGeckoId(id: string | undefined): string | undefined {
  return id?.startsWith("solana_") ? id.slice("solana_".length) : undefined;
}

async function geckoPools(kind: "trending_pools" | "new_pools"): Promise<string[]> {
  type Resp = { data: { relationships: { base_token: { data: { id: string } } } }[] };
  const pages = kind === "trending_pools" ? [1, 2] : [1];
  const mints: string[] = [];
  for (const page of pages) {
    const r = await geckoJson<Resp>(`https://api.geckoterminal.com/api/v2/networks/solana/${kind}?page=${page}`);
    for (const p of r.data) {
      const m = mintFromGeckoId(p.relationships.base_token.data.id);
      if (m) mints.push(m);
    }
  }
  return mints;
}

async function dexscreenerFeeds(): Promise<string[]> {
  type Item = { chainId: string; tokenAddress: string; description?: string };
  const feeds = [
    "https://api.dexscreener.com/token-profiles/latest/v1",
    "https://api.dexscreener.com/token-boosts/latest/v1",
    "https://api.dexscreener.com/token-boosts/top/v1",
  ];
  const mints: string[] = [];
  for (const url of feeds) {
    const items = await getJson<Item[]>(url);
    for (const it of items) {
      if (it.chainId !== "solana") continue;
      mints.push(it.tokenAddress);
      if (it.description) profileDescriptions.set(it.tokenAddress, it.description);
    }
  }
  return mints;
}

/** Collect candidate token mints from every discovery source. A failing source is skipped, not fatal. */
export async function discoverCandidates(): Promise<string[]> {
  const results = await Promise.allSettled([
    geckoPools("trending_pools"),
    geckoPools("new_pools"),
    dexscreenerFeeds(),
  ]);
  const mints = new Set<string>();
  for (const r of results) {
    if (r.status === "fulfilled") r.value.forEach((m) => mints.add(m));
    else console.warn("[sources] discovery source failed:", r.reason?.message ?? r.reason);
  }
  for (const m of [SOL_MINT, ...STABLES]) mints.delete(m);
  return [...mints];
}

/** Fetch pair stats for mints (30 per request) and keep the most liquid pair per token. */
export async function fetchBestPairs(mints: string[]): Promise<Pair[]> {
  const best = new Map<string, Pair>();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    let pairs: Pair[];
    try {
      pairs = await getJson<Pair[]>(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(",")}`);
    } catch (err) {
      console.warn("[sources] pair fetch failed:", (err as Error).message);
      continue;
    }
    for (const p of pairs) {
      if (p.chainId !== "solana" || STABLES.has(p.baseToken.address)) continue;
      const key = p.baseToken.address;
      const prev = best.get(key);
      if (!prev || (p.liquidity?.usd ?? 0) > (prev.liquidity?.usd ?? 0)) best.set(key, p);
    }
  }
  return [...best.values()];
}

export async function fetchPairForMint(mint: string): Promise<Pair | undefined> {
  const [pair] = await fetchBestPairs([mint]);
  return pair;
}
