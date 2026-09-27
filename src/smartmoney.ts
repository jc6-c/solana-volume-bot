// Smart-money check: which of your tracked wallets traded this pool recently (GeckoTerminal trade feed, no API key).

import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { poolTrades, type PoolTrade } from "./gecko.js";
import type { Pair } from "./sources.js";

export interface TrackedWallet {
  address: string;
  name: string;
  group: string;
}

export interface WalletActivity extends TrackedWallet {
  buyUsd: number;
  sellUsd: number;
  lastAt: number; // ms timestamp of the wallet's most recent trade in the window
}

export interface SmartMoney {
  wallets: WalletActivity[]; // sorted by most recent
  buyers: number; // tracked wallets net buying
  sellers: number; // tracked wallets net selling
  netUsd: number;
  windowMin: number; // how far back the fetched trades reach
  minTradeUsd: number; // trades smaller than this were not checked
}

/**
 * Accepts either this project's format ({address, name, group}) or a wallet-tracker export
 * ({trackedWalletAddress, name, groups: [...]}), so a fresh export can be dropped in as-is.
 */
function loadWallets(path: string): Map<string, TrackedWallet> {
  const map = new Map<string, TrackedWallet>();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.warn(`[smartmoney] no wallet list loaded from ${path}: ${(err as Error).message}`);
    return map;
  }
  for (const w of raw as Record<string, unknown>[]) {
    const address = (w.address ?? w.trackedWalletAddress) as string | undefined;
    if (!address) continue;
    const group = (w.group as string) ?? (w.groups as string[] | undefined)?.[0] ?? "Main";
    map.set(address, { address, name: (w.name as string) || address.slice(0, 4), group });
  }
  console.log(`[smartmoney] tracking ${map.size} wallets from ${path}`);
  return map;
}

export const trackedWallets = loadWallets(config.trackedWalletsFile);

export async function smartMoney(pair: Pair): Promise<SmartMoney | null> {
  if (trackedWallets.size === 0) return null;
  const mint = pair.baseToken.address;
  // The feed returns the last 300 trades. On busy coins that's only a minute or two, so raise the
  // minimum trade size with volume (e.g. $2M/h -> $1K) to reach further back.
  const minUsd = Math.round(Math.max(config.smartMinTradeUsd, (pair.volume.h1 ?? 0) / 2000));
  let trades: PoolTrade[];
  try {
    trades = await poolTrades(pair.pairAddress, minUsd);
  } catch (err) {
    console.warn(`[smartmoney] trades fetch failed for ${pair.baseToken.symbol}:`, (err as Error).message);
    return null;
  }

  const activity = new Map<string, WalletActivity>();
  let oldest = Date.now();
  for (const t of trades) {
    const at = Date.parse(t.block_timestamp);
    oldest = Math.min(oldest, at);
    const w = trackedWallets.get(t.tx_from_address);
    if (!w) continue;
    const usd = Number(t.volume_in_usd) || 0;
    const a = activity.get(w.address) ?? { ...w, buyUsd: 0, sellUsd: 0, lastAt: 0 };
    if (t.to_token_address === mint) a.buyUsd += usd;
    else if (t.from_token_address === mint) a.sellUsd += usd;
    a.lastAt = Math.max(a.lastAt, at);
    activity.set(w.address, a);
  }

  const wallets = [...activity.values()].sort((a, b) => b.lastAt - a.lastAt);
  return {
    wallets,
    buyers: wallets.filter((w) => w.buyUsd > w.sellUsd).length,
    sellers: wallets.filter((w) => w.sellUsd > w.buyUsd).length,
    netUsd: wallets.reduce((s, w) => s + w.buyUsd - w.sellUsd, 0),
    windowMin: trades.length ? Math.round((Date.now() - oldest) / 60_000) : 0,
    minTradeUsd: minUsd,
  };
}
