// Runs one scan and prints results to the terminal — no Discord needed.
// Usage: npm run dry-run            (uses narrative scoring if enabled)
//        NARRATIVE_ENABLED=false npm run dry-run

import { config } from "./config.js";
import { scan } from "./scanner.js";

const r = await scan(config, () => false);
console.log(`Scanned ${r.scanned} pairs · ${r.spiking} spiking · ${r.alerts.length} alerts`);
console.log("Filtered out:", r.rejected);
for (const c of r.alerts) {
  const s = c.signal;
  console.log(
    `\n$${c.pair.baseToken.symbol} (${c.pair.baseToken.name}) ${c.pair.url}\n` +
      `  1h vol $${Math.round(s.volH1).toLocaleString()} · ${s.spikeRatio.toFixed(1)}x · buys ${(s.buyRatioH1 * 100).toFixed(0)}% · ` +
      `MC $${Math.round(s.marketCapUsd).toLocaleString()} · vol score ${c.volumeScore}` +
      (c.rug ? `\n  rugcheck ${c.rug.score}, LP locked ${c.rug.lpLockedPct.toFixed(0)}%` : "") +
      (c.manipulation?.flags.length ? `\n  ⚠️ ${c.manipulation.flags.map((f) => f.detail).join(" | ")}` : "") +
      (c.smart
        ? `\n  smart money ${c.smart.buyers} buying / ${c.smart.sellers} selling${c.smartConfirmed ? " (confirmed)" : ""}: ` +
          c.smart.wallets.map((w) => `${w.name} ${w.buyUsd >= w.sellUsd ? "+" : "-"}$${Math.round(Math.abs(w.buyUsd - w.sellUsd))}`).join(", ")
        : "") +
      (c.narrative ? `\n  narrative ${c.narrative.verdict} ${c.narrative.score}/10: ${c.narrative.narrative}` : ""),
  );
}
