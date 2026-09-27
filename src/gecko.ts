// Shared GeckoTerminal client: the free API rate-limits hard, so every call goes through one paced queue.

// The free tier is roughly 10 requests/min in practice, so default to one call every 6s.
const MIN_GAP_MS = Number(process.env.GECKO_MIN_GAP_MS || 6000);
let chain: Promise<unknown> = Promise.resolve();
let lastCall = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function paced(url: string): Promise<Response> {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  return fetch(url, { headers: { accept: "application/json" } });
}

/** GET JSON from GeckoTerminal, one request at a time, retrying up to twice after a 429. */
export function geckoJson<T>(url: string): Promise<T> {
  const run = async (): Promise<T> => {
    let res = await paced(url);
    for (let attempt = 1; res.status === 429 && attempt <= 2; attempt++) {
      const retryAfter = Number(res.headers.get("retry-after")) || 30 * attempt;
      await sleep(retryAfter * 1000);
      res = await paced(url);
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}`);
    return (await res.json()) as T;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

export interface PoolTrade {
  block_number: number;
  block_timestamp: string;
  tx_from_address: string;
  from_token_address: string;
  to_token_address: string;
  volume_in_usd: string;
}

/** The pool's most recent 300 trades, optionally only those above `minUsd`. */
export async function poolTrades(pool: string, minUsd = 0): Promise<PoolTrade[]> {
  const q = minUsd > 0 ? `?trade_volume_in_usd_greater_than=${minUsd}` : "";
  const r = await geckoJson<{ data: { attributes: PoolTrade }[] }>(
    `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/trades${q}`,
  );
  return r.data.map((d) => d.attributes);
}
