// Narrative scoring: Claude searches the web to judge whether a token rides a real, current narrative.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config } from "./config.js";
import { profileDescriptions, type Pair } from "./sources.js";
import type { VolumeSignal } from "./signals.js";

export const NarrativeSchema = z.object({
  score: z.number().describe("0-10. 10 = strong, timely, widely-discussed narrative; 0 = no narrative at all"),
  verdict: z.enum(["strong", "moderate", "weak", "none"]),
  category: z.enum([
    "news_event",
    "celebrity_influencer",
    "politics",
    "ai_tech",
    "animal_meme_culture",
    "platform_ecosystem",
    "community_cto",
    "copycat",
    "unknown",
  ]),
  narrative: z.string().describe("One or two sentences: what the coin is about and why people care right now"),
  catalysts: z.array(z.string()).describe("Concrete recent events/posts driving attention, with dates if known"),
  redFlags: z.array(z.string()).describe("e.g. copycat of an older ticker, fake socials, stale meme, bundled launch"),
});

export type Narrative = z.infer<typeof NarrativeSchema>;

const SYSTEM = `You evaluate Solana memecoins for a trading-alert bot. Your job is to judge the NARRATIVE only: is this coin attached to something people are genuinely paying attention to right now?

Use web search to check for the ticker/name on X/Twitter, news, and crypto media. Distinguish:
- Strong: a fresh real-world event, viral meme, or major personality/platform the coin clearly references, with live discussion in the last few days.
- Moderate: a recognisable theme with some current chatter, but crowded or fading.
- Weak: generic meme, no evidence of outside attention beyond the chart.
- None: nothing found, or the coin is an obvious copycat of an existing ticker.

Be sceptical. Volume alone is not a narrative. Flag copycats (same name as a bigger, older coin), fake or search-link "socials", and stale memes. Keep findings concise and factual.`;

let client: Anthropic | null = null;
const cache = new Map<string, { at: number; value: Narrative | null }>();
const CACHE_MS = 3 * 60 * 60 * 1000;

function describeToken(pair: Pair, signal: VolumeSignal): string {
  const links = [
    ...(pair.info?.websites ?? []).map((w) => `website: ${w.url}`),
    ...(pair.info?.socials ?? []).map((s) => `${s.type}: ${s.url}`),
  ];
  const desc = profileDescriptions.get(pair.baseToken.address);
  return [
    `Name: ${pair.baseToken.name}`,
    `Ticker: $${pair.baseToken.symbol}`,
    `Mint: ${pair.baseToken.address}`,
    `Pair age: ${signal.ageHours.toFixed(1)}h`,
    `Market cap: $${Math.round(signal.marketCapUsd).toLocaleString()}`,
    `1h volume: $${Math.round(signal.volH1).toLocaleString()} (${signal.spikeRatio.toFixed(1)}x normal)`,
    desc ? `Project description: ${desc}` : "Project description: (none)",
    links.length ? `Links:\n${links.join("\n")}` : "Links: (none)",
    `Today's date: ${new Date().toISOString().slice(0, 10)}`,
  ].join("\n");
}

export async function scoreNarrative(pair: Pair, signal: VolumeSignal): Promise<Narrative | null> {
  if (!config.narrativeEnabled) return null;
  const mint = pair.baseToken.address;
  const hit = cache.get(mint);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  client ??= new Anthropic();
  let value: Narrative | null = null;
  try {
    const response = await client.beta.messages.parse({
      model: config.narrativeModel,
      max_tokens: 16000,
      system: SYSTEM,
      // Server-side fallbacks: if the model declines, the API retries on a fallback model in the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(NarrativeSchema) },
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 4 }],
      messages: [{ role: "user", content: describeToken(pair, signal) }],
    });
    if (response.stop_reason === "refusal") {
      console.warn(`[narrative] refused for ${pair.baseToken.symbol}:`, response.stop_details?.category);
    } else {
      value = response.parsed_output ?? null;
    }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("[narrative] Anthropic auth failed - set ANTHROPIC_API_KEY or NARRATIVE_ENABLED=false");
    } else if (err instanceof Anthropic.RateLimitError) {
      console.warn("[narrative] rate limited; will retry next scan");
      return null; // don't cache
    } else if (err instanceof Anthropic.APIError) {
      console.error(`[narrative] API error ${err.status}:`, err.message);
    } else {
      console.error("[narrative] failed:", err);
    }
  }
  cache.set(mint, { at: Date.now(), value });
  return value;
}
