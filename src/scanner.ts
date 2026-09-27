import { config, type Config } from "./config.js";
import { checkManipulation, type ManipulationReport } from "./manipulation.js";
import { scoreNarrative, type Narrative } from "./narrative.js";
import { rugcheck, type RugReport } from "./rugcheck.js";
import { smartMoney, type SmartMoney } from "./smartmoney.js";
import { computeSignal, rejectReason, volumeScore, type VolumeSignal } from "./signals.js";
import { discoverCandidates, fetchBestPairs, fetchPairForMint, type Pair } from "./sources.js";

export interface Candidate {
  pair: Pair;
  signal: VolumeSignal;
  volumeScore: number;
  rug: RugReport | null;
  narrative: Narrative | null;
  smart: SmartMoney | null;
  manipulation: ManipulationReport | null;
  /** Enough tracked wallets are net buying to count as confirmation. */
  smartConfirmed: boolean;
}

export interface ScanResult {
  scanned: number;
  spiking: number;
  alerts: Candidate[];
  rejected: Record<string, number>;
}

function safetyReject(rug: RugReport | null, cfg: Config): string | null {
  if (!rug) return null; // RugCheck unavailable: don't block, the embed will say "unknown"
  if (rug.dangers.length) return `rugcheck danger: ${rug.dangers.map((d) => d.name).join(", ")}`;
  if (rug.score > cfg.maxRugcheckScore) return "rugcheck score too high";
  if (rug.lpLockedPct < cfg.minLpLockedPct) return "LP not locked";
  return null;
}

/**
 * One full pass: discover -> volume filter -> safety -> narrative.
 * `isCoolingDown` lets the caller skip tokens it alerted on recently, before any paid LLM call.
 */
export async function scan(cfg: Config, isCoolingDown: (mint: string) => boolean): Promise<ScanResult> {
  const mints = await discoverCandidates();
  const pairs = await fetchBestPairs(mints);
  const rejected: Record<string, number> = {};
  const bump = (reason: string) => (rejected[reason] = (rejected[reason] ?? 0) + 1);

  const spiking: Candidate[] = [];
  for (const pair of pairs) {
    const signal = computeSignal(pair);
    const reason = rejectReason(signal, cfg);
    if (reason) {
      bump(reason);
      continue;
    }
    if (isCoolingDown(pair.baseToken.address)) {
      bump("cooldown");
      continue;
    }
    spiking.push({ pair, signal, volumeScore: volumeScore(signal), rug: null, narrative: null, smart: null, smartConfirmed: false, manipulation: null });
  }
  spiking.sort((a, b) => b.volumeScore - a.volumeScore);

  const alerts: Candidate[] = [];
  let smartChecks = 0;
  for (const c of spiking) {
    c.rug = await rugcheck(c.pair.baseToken.address);
    const unsafe = safetyReject(c.rug, cfg);
    if (unsafe) {
      bump(unsafe.startsWith("rugcheck danger") ? "rugcheck danger" : unsafe);
      continue;
    }

    // Deep checks (trade-level data) are free but rate-limited, so only the top candidates get them.
    // They run before the narrative check because they can veto the coin without a paid LLM call.
    if (smartChecks < cfg.smartMaxChecks) {
      smartChecks++;
      c.manipulation = await checkManipulation(c.pair);
      if (c.manipulation.flags.length >= cfg.manipulationBlockFlags) {
        bump("manipulation");
        console.log(`[scan] blocked $${c.pair.baseToken.symbol}:`, c.manipulation.flags.map((f) => f.detail).join(" | "));
        continue;
      }
      c.smart = await smartMoney(c.pair);
    }
    if (c.smart) {
      if (cfg.smartBlockOnExit && c.smart.sellers >= 2 && c.smart.netUsd < 0) {
        bump("smart money exiting");
        continue;
      }
      c.smartConfirmed = c.smart.buyers >= cfg.smartMinBuyers;
    }

    if (cfg.narrativeEnabled) {
      c.narrative = await scoreNarrative(c.pair, c.signal);
      const narrativeOk = !!c.narrative && c.narrative.score >= cfg.minNarrativeScore;
      if (!narrativeOk && !(c.smartConfirmed && cfg.smartBypassNarrative)) {
        bump("weak narrative");
        continue;
      }
    }
    alerts.push(c);
  }
  // Smart-money-confirmed coins first, then by volume score.
  alerts.sort((a, b) => Number(b.smartConfirmed) - Number(a.smartConfirmed) || b.volumeScore - a.volumeScore);

  return { scanned: pairs.length, spiking: spiking.length, alerts, rejected };
}

/** Full analysis of a single token regardless of filters (for the /check command). */
export async function analyze(mint: string): Promise<Candidate | null> {
  const pair = await fetchPairForMint(mint);
  if (!pair) return null;
  const signal = computeSignal(pair);
  const [rug, narrative, smart, manipulation] = await Promise.all([
    rugcheck(mint),
    scoreNarrative(pair, signal),
    smartMoney(pair),
    checkManipulation(pair),
  ]);
  const smartConfirmed = !!smart && smart.buyers >= config.smartMinBuyers;
  return { pair, signal, volumeScore: volumeScore(signal), rug, narrative, smart, smartConfirmed, manipulation };
}
