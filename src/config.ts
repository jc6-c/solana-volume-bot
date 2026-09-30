import "dotenv/config";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
}

export function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

export const config = {
  // Discord settings are validated in index.ts so the dry-run script works without them.
  discordGuildId: process.env.DISCORD_GUILD_ID || undefined,

  // Set NARRATIVE_ENABLED=false to alert on volume + safety alone (no LLM API needed).
  narrativeEnabled: process.env.NARRATIVE_ENABLED !== "false",
  narrativeProvider: process.env.NARRATIVE_PROVIDER === "gemini" ? ("gemini" as const) : ("claude" as const),
  narrativeModel:
    process.env.NARRATIVE_MODEL || (process.env.NARRATIVE_PROVIDER === "gemini" ? "gemini-3.5-flash" : "claude-opus-5"),
  minNarrativeScore: num("MIN_NARRATIVE_SCORE", 6),

  // Ping added to spike alerts: "@here", "@everyone", a role like "<@&ROLE_ID>", or empty for none.
  alertMention: process.env.ALERT_MENTION ?? "@here",

  scanIntervalSec: num("SCAN_INTERVAL_SEC", 60),
  alertCooldownMin: num("ALERT_COOLDOWN_MIN", 120),

  // Volume-spike filters
  minLiquidityUsd: num("MIN_LIQUIDITY_USD", 15_000),
  minVolumeH1Usd: num("MIN_VOLUME_H1_USD", 75_000),
  minSpikeRatio: num("MIN_SPIKE_RATIO", 3), // last-hour volume vs. average hourly volume
  minMarketCapUsd: num("MIN_MARKET_CAP_USD", 50_000),
  maxMarketCapUsd: num("MAX_MARKET_CAP_USD", 50_000_000),
  maxPairAgeHours: num("MAX_PAIR_AGE_HOURS", 24 * 14),
  minBuyRatio: num("MIN_BUY_RATIO", 0.45), // buys / (buys + sells) over 1h

  // Smart money (tracked wallets)
  trackedWalletsFile: process.env.TRACKED_WALLETS_FILE || "data/tracked-wallets.json",
  smartMinTradeUsd: num("SMART_MIN_TRADE_USD", 100), // ignore dust trades; also stretches the lookback window
  smartMinBuyers: num("SMART_MIN_BUYERS", 2), // this many tracked wallets net buying = "smart money confirmed"
  smartBypassNarrative: process.env.SMART_BYPASS_NARRATIVE !== "false", // confirmed coins alert even with a weak narrative
  smartBlockOnExit: process.env.SMART_BLOCK_ON_EXIT !== "false", // drop coins that 2+ tracked wallets are net selling
  smartMaxChecks: num("SMART_MAX_CHECKS", 8), // per scan; GeckoTerminal calls are paced ~6s apart

  // Watchlist (/watchlist)
  watchlistFile: process.env.WATCHLIST_FILE || "data/watchlist.json",
  watchlistChannelId: process.env.WATCHLIST_CHANNEL_ID || undefined, // defaults to ALERT_CHANNEL_ID
  watchCheckSec: num("WATCH_CHECK_SEC", 60), // how often watched tokens are checked for spikes
  watchReportMin: num("WATCH_REPORT_MIN", 60), // how often the summary report is posted (0 = never)
  watchSpikeRatio: num("WATCH_SPIKE_RATIO", 3),
  watchMinVolumeH1Usd: num("WATCH_MIN_VOLUME_H1_USD", 10_000), // lower than the main scan: you already picked these

  // Manipulation detection (bundled supply, bot micro-buys, coordinated sells)
  manipulationBlockFlags: num("MANIPULATION_BLOCK_FLAGS", 2), // drop coins with this many red flags; 1 flag = warning only
  bundleMinWallets: num("BUNDLE_MIN_WALLETS", 8), // top holders within ±5% of each other
  microBuyUsd: num("MICRO_BUY_USD", 5),
  microBuyShare: num("MICRO_BUY_SHARE", 0.4), // share of recent buys under MICRO_BUY_USD
  equalSellMin: num("EQUAL_SELL_MIN", 4), // distinct wallets selling within ±3% of the same $ amount...
  equalSellWindowSec: num("EQUAL_SELL_WINDOW_SEC", 120), // ...all within this many seconds of each other
  maxLiqTurnover: num("MAX_LIQ_TURNOVER", 10), // hourly volume ÷ pool liquidity; established coins are ~0-2
  instantBondMaxBuys: num("INSTANT_BOND_MAX_BUYS", 5), // pump.fun curve filled in this many buys or fewer

  // Safety filters
  maxRugcheckScore: num("MAX_RUGCHECK_SCORE", 5000), // RugCheck raw score; higher = riskier
  minLpLockedPct: num("MIN_LP_LOCKED_PCT", 0),
};

export type Config = typeof config;
