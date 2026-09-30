// Run: npx tsx src/narrative.check.ts
import assert from "node:assert";
import { parseNarrativeJson } from "./narrative.js";

const ok = { score: 7, verdict: "strong", category: "news_event", narrative: "x", catalysts: [], redFlags: [] };
assert.deepEqual(parseNarrativeJson("```json\n" + JSON.stringify(ok) + "\n```"), ok);
assert.deepEqual(parseNarrativeJson("Here you go: " + JSON.stringify(ok)), ok);
assert.equal(parseNarrativeJson("no json"), null);
assert.equal(parseNarrativeJson(JSON.stringify({ ...ok, verdict: "huge" })), null);
console.log("narrative parse checks ok");
