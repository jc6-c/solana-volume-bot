// Token safety checks via RugCheck's free public API.

export interface RugRisk {
  name: string;
  description?: string;
  level?: string; // "danger" | "warn" | "info"
  value?: string;
}

export interface RugReport {
  score: number;
  lpLockedPct: number;
  risks: RugRisk[];
  dangers: RugRisk[];
}

export async function rugcheck(mint: string): Promise<RugReport | null> {
  try {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
    if (!res.ok) return null;
    const r = (await res.json()) as { score?: number; lpLockedPct?: number; risks?: RugRisk[] };
    const risks = r.risks ?? [];
    return {
      score: r.score ?? 0,
      lpLockedPct: r.lpLockedPct ?? 0,
      risks,
      dangers: risks.filter((x) => x.level === "danger"),
    };
  } catch {
    return null;
  }
}
