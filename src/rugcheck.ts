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

let queue: Promise<void> = Promise.resolve();
let lastRequestTime = 0;
const RUGCHECK_PACE_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Paced fetch to respect RugCheck free rate limits and handle 429s. */
export async function rugcheckFetch(url: string, init?: RequestInit): Promise<Response> {
  const run = async (): Promise<Response> => {
    const elapsed = Date.now() - lastRequestTime;
    if (elapsed < RUGCHECK_PACE_MS) {
      await sleep(RUGCHECK_PACE_MS - elapsed);
    }
    lastRequestTime = Date.now();
    let res = await fetch(url, init);
    if (res.status === 429) {
      console.warn(`[rugcheck] rate limited (429), retrying ${url}...`);
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = !isNaN(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000;
      await sleep(waitMs);
      lastRequestTime = Date.now();
      res = await fetch(url, init);
    }
    return res;
  };

  const task = queue.then(() => run(), () => run());
  queue = task.then(() => {}, () => {});
  return task;
}

export async function rugcheck(mint: string): Promise<RugReport | null> {
  try {
    const res = await rugcheckFetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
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
