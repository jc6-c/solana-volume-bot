import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { config } from "./config.js";
import type { Candidate } from "./scanner.js";
import { isWatchSpike, type WatchStatus } from "./watchlist.js";

const usd = (n: number) =>
  n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`;
/** "$WIF" and "WIF" both display as "$WIF". */
export const ticker = (symbol: string) => `$${symbol.replace(/^\$/, "")}`;
const pct = (n: number | undefined) => (n === undefined ? "–" : `${n > 0 ? "+" : ""}${n.toFixed(1)}%`);

const VERDICT_COLOR = { strong: 0x22c55e, moderate: 0xeab308, weak: 0xf97316, none: 0x6b7280 } as const;

const ago = (ms: number) => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""} ago`;
};

export function candidateEmbed(c: Candidate, title?: string): EmbedBuilder {
  const { pair, signal: s, rug, narrative: n, smart, manipulation: m } = c;
  const blocked = !!m && m.flags.length >= config.manipulationBlockFlags;
  title ??= c.smartConfirmed ? "🧠 Smart money + volume spike" : "🚨 Volume spike";
  const mint = pair.baseToken.address;

  const links = [
    `[DexScreener](${pair.url})`,
    `[Birdeye](https://birdeye.so/token/${mint}?chain=solana)`,
    `[RugCheck](https://rugcheck.xyz/tokens/${mint})`,
    `[Solscan](https://solscan.io/token/${mint})`,
    ...(pair.info?.socials ?? []).slice(0, 3).map((x) => `[${x.type}](${x.url})`),
  ].join(" · ");

  const e = new EmbedBuilder()
    .setTitle(`${title}: ${ticker(pair.baseToken.symbol)} — ${pair.baseToken.name}`.slice(0, 256))
    .setURL(pair.url)
    .setColor(blocked ? 0xdc2626 : n ? VERDICT_COLOR[n.verdict] : 0x3b82f6)
    .setDescription(`\`${mint}\`\n${links}`)
    .addFields(
      {
        name: "Volume",
        value: [
          `1h: **${usd(s.volH1)}** (${s.spikeRatio.toFixed(1)}× normal)`,
          `5m pace: ${s.acceleration.toFixed(2)}× the 1h pace`,
          `Buys: ${(s.buyRatioH1 * 100).toFixed(0)}% of 1h txns`,
          `Volume score: **${c.volumeScore}/10**`,
        ].join("\n"),
        inline: true,
      },
      {
        name: "Market",
        value: [
          `MC: ${usd(s.marketCapUsd)}`,
          `Liq: ${usd(s.liquidityUsd)}`,
          `Age: ${s.ageHours < 48 ? `${s.ageHours.toFixed(1)}h` : `${(s.ageHours / 24).toFixed(0)}d`}`,
          `Δ 1h ${pct(pair.priceChange?.h1)} · 24h ${pct(pair.priceChange?.h24)}`,
        ].join("\n"),
        inline: true,
      },
      {
        name: "Safety (RugCheck)",
        value: rug
          ? [
              `Score: ${rug.score}${rug.dangers.length ? " ⛔" : ""}`,
              `LP locked: ${rug.lpLockedPct.toFixed(0)}%`,
              rug.risks.length ? `Risks: ${rug.risks.map((r) => r.name).slice(0, 4).join(", ")}` : "No flagged risks",
            ].join("\n")
          : "Unavailable",
        inline: true,
      },
    );

  if (m?.flags.length) {
    e.addFields({
      name: `${blocked ? "⛔ Likely rug setup" : "⚠️ Manipulation warning"} (${m.flags.length} red flag${m.flags.length > 1 ? "s" : ""})`,
      value: m.flags.map((f) => `• ${f.detail}`).join("\n").slice(0, 1024),
    });
  }

  if (smart) {
    const lines = smart.wallets.slice(0, 6).map((w) => {
      const net = w.buyUsd - w.sellUsd;
      const tag = w.group !== "Main" ? ` [${w.group}]` : "";
      return `${net >= 0 ? "🟢" : "🔴"} **${w.name}**${tag} ${net >= 0 ? "bought" : "sold"} ${usd(Math.abs(net))} · ${ago(w.lastAt)}`;
    });
    if (smart.wallets.length > 6) lines.push(`…and ${smart.wallets.length - 6} more`);
    e.addFields({
      name: `Smart money: ${smart.buyers} buying · ${smart.sellers} selling (last ~${smart.windowMin}m, trades ≥ ${usd(smart.minTradeUsd)})${c.smartConfirmed ? " ✅" : ""}`,
      value: (lines.join("\n") || "No tracked wallets in recent trades").slice(0, 1024),
    });
  }

  if (n) {
    e.addFields({
      name: `Narrative: ${n.verdict.toUpperCase()} (${n.score}/10) · ${n.category.replaceAll("_", " ")}`,
      value: [
        n.narrative,
        n.catalysts.length ? `**Catalysts:** ${n.catalysts.slice(0, 3).join("; ")}` : "",
        n.redFlags.length ? `**Red flags:** ${n.redFlags.slice(0, 3).join("; ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1024),
    });
  }
  if (pair.info?.imageUrl) e.setThumbnail(pair.info.imageUrl);
  return e.setFooter({ text: "Not financial advice · most memecoins go to zero" }).setTimestamp();
}

/** Copy CA / Refresh / Delete buttons under a token alert. Handled in index.ts by customId prefix. */
export function candidateButtons(mint: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ca:${mint}`).setLabel("Copy CA").setEmoji("📋").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`refresh:${mint}`).setLabel("Refresh").setEmoji("🔄").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("delete").setLabel("Delete").setEmoji("🗑️").setStyle(ButtonStyle.Danger),
  );
}

/** Summary table of the watchlist. `spiking` marks rows that meet the watch spike threshold. */
export function watchlistEmbed(rows: WatchStatus[], title = "👀 Watchlist report"): EmbedBuilder {
  const lines = rows
    .sort((a, b) => (b.signal?.spikeRatio ?? 0) - (a.signal?.spikeRatio ?? 0))
    .map(({ item, pair, signal: s }) => {
      if (!pair || !s) return `**${ticker(item.symbol)}** — no DEX pair found`;
      const flag = isWatchSpike(s) ? "🔥" : "▫️";
      return (
        `${flag} [**${ticker(item.symbol)}**](${pair.url}) ${usd(s.marketCapUsd)} MC · 1h ${pct(pair.priceChange?.h1)} · ` +
        `vol ${usd(s.volH1)} (${s.spikeRatio.toFixed(1)}×)`
      );
    });
  return new EmbedBuilder()
    .setTitle(title)
    .setColor(0x8b5cf6)
    .setDescription(lines.join("\n").slice(0, 4096) || "Watchlist is empty — add tokens with `/watchlist add`.")
    .setFooter({ text: `🔥 = volume ≥ ${config.watchSpikeRatio}× normal and ≥ ${usd(config.watchMinVolumeH1Usd)}/h` })
    .setTimestamp();
}
