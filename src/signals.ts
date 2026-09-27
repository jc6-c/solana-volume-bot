import type { Config } from "./config.js";
import type { Pair } from "./sources.js";

export interface VolumeSignal {
  volH1: number;
  /** Last-hour volume divided by the token's average hourly volume (age-adjusted for tokens < 24h old). */
  spikeRatio: number;
  /** Last-5-minute volume pace vs. the last hour's pace. >1 means still accelerating. */
  acceleration: number;
  buyRatioH1: number;
  /** 24h volume / liquidity: how hard the pool is being traded. */
  turnover: number;
  ageHours: number;
  liquidityUsd: number;
  marketCapUsd: number;
}

export function computeSignal(p: Pair): VolumeSignal {
  const v = p.volume;
  const volH1 = v.h1 ?? 0;
  const volH24 = v.h24 ?? 0;
  const volH6 = v.h6 ?? 0;
  const ageHours = p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 3_600_000 : 24 * 365;

  // Baseline hourly volume: use the 24h window, but for young pairs only divide by the hours they've existed.
  // Exclude the current hour from the baseline so a spike doesn't dilute its own comparison.
  const baselineHours = Math.max(1, Math.min(24, ageHours) - 1);
  const baseline24 = Math.max(0, volH24 - volH1) / baselineHours;
  const baseline6 = Math.max(0, volH6 - volH1) / Math.max(1, Math.min(6, ageHours) - 1);
  // Brand-new pairs have no history (all their volume is in the last hour), so compare against a
  // floor of $5K/h, a typical quiet small-cap hour, instead of dividing by ~0.
  const baseline = Math.max(baseline24, baseline6 * 0.5, 5_000);

  const buys = p.txns?.h1?.buys ?? 0;
  const sells = p.txns?.h1?.sells ?? 0;

  return {
    volH1,
    spikeRatio: volH1 / baseline,
    acceleration: volH1 > 0 ? ((v.m5 ?? 0) * 12) / volH1 : 0,
    buyRatioH1: buys + sells > 0 ? buys / (buys + sells) : 0,
    turnover: volH24 / Math.max(1, p.liquidity?.usd ?? 0),
    ageHours,
    liquidityUsd: p.liquidity?.usd ?? 0,
    marketCapUsd: p.marketCap ?? p.fdv ?? 0,
  };
}

/** Returns null if the pair passes, otherwise the first reason it was filtered out. */
export function rejectReason(s: VolumeSignal, cfg: Config): string | null {
  if (s.liquidityUsd < cfg.minLiquidityUsd) return "low liquidity";
  if (s.volH1 < cfg.minVolumeH1Usd) return "low 1h volume";
  if (s.spikeRatio < cfg.minSpikeRatio) return "no volume spike";
  if (s.marketCapUsd < cfg.minMarketCapUsd || s.marketCapUsd > cfg.maxMarketCapUsd) return "market cap out of range";
  if (s.ageHours > cfg.maxPairAgeHours) return "pair too old";
  if (s.buyRatioH1 < cfg.minBuyRatio) return "sell pressure";
  return null;
}

/** 0-10 heuristic for how abnormal the volume is. */
export function volumeScore(s: VolumeSignal): number {
  const spike = Math.min(4, Math.log2(Math.max(1, s.spikeRatio))); // 16x spike maxes out
  const accel = Math.min(2, Math.max(0, s.acceleration - 0.5) * 2);
  const buys = Math.min(2, Math.max(0, (s.buyRatioH1 - 0.5) * 10));
  const turnover = Math.min(2, s.turnover / 10);
  return Math.round((spike + accel + buys + turnover) * 10) / 10;
}
