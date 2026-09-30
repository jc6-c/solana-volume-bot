// Narrative scoring: Claude or Gemini (NARRATIVE_PROVIDER) searches the web to judge whether a token rides a real, current narrative.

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

class RateLimited extends Error {}

async function claudeNarrative(pair: Pair, input: string): Promise<Narrative | null> {
  client ??= new Anthropic();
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
      messages: [{ role: "user", content: input }],
    });
    if (response.stop_reason === "refusal") {
      console.warn(`[narrative] refused for ${pair.baseToken.symbol}:`, response.stop_details?.category);
      return null;
    }
    return response.parsed_output ?? null;
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) throw new RateLimited();
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("[narrative] Anthropic auth failed - set ANTHROPIC_API_KEY or NARRATIVE_ENABLED=false");
    } else if (err instanceof Anthropic.APIError) {
      console.error(`[narrative] API error ${err.status}:`, err.message);
    } else throw err;
    return null;
  }
}

/** Pull the JSON object out of a model reply (tolerates ```json fences or stray prose) and validate it. */
export function parseNarrativeJson(text: string): Narrative | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const parsed = NarrativeSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Gemini with Google Search grounding. JSON is requested in the prompt and validated with zod rather than
// via responseJsonSchema, because not every Gemini model allows a response schema together with search.
async function geminiNarrative(pair: Pair, input: string): Promise<Narrative | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error("[narrative] GEMINI_API_KEY is not set - set it or NARRATIVE_ENABLED=false");
    return null;
  }
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.narrativeModel)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: `${SYSTEM}

Reply with ONLY a JSON object (no prose, no code fences) matching this JSON Schema:
${JSON.stringify(z.toJSONSchema(NarrativeSchema))}`,
            },
          ],
        },
        contents: [{ role: "user", parts: [{ text: input }] }],
        tools: [{ google_search: {} }],
      }),
    },
  );
  if (res.status === 429) throw new RateLimited();
  if (!res.ok) {
    console.error(`[narrative] Gemini error ${res.status}:`, (await res.text()).slice(0, 300));
    return null;
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
  };
  const cand = data.candidates?.[0];
  const text = cand?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  const value = parseNarrativeJson(text);
  if (!value) {
    const why = data.promptFeedback?.blockReason ?? cand?.finishReason ?? "unparseable reply";
    console.warn(`[narrative] Gemini gave no usable result for ${pair.baseToken.symbol} (${why}):`, text.slice(0, 200));
  }
  return value;
}

export async function scoreNarrative(pair: Pair, signal: VolumeSignal): Promise<Narrative | null> {
  if (!config.narrativeEnabled) return null;
  const mint = pair.baseToken.address;
  const hit = cache.get(mint);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  let value: Narrative | null = null;
  try {
    const input = describeToken(pair, signal);
    value = config.narrativeProvider === "gemini" ? await geminiNarrative(pair, input) : await claudeNarrative(pair, input);
  } catch (err) {
    if (err instanceof RateLimited) {
      console.warn("[narrative] rate limited; will retry next scan");
      return null; // don't cache
    }
    console.error("[narrative] failed:", err);
  }
  cache.set(mint, { at: Date.now(), value });
  return value;
}
