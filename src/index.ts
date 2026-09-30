import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  type SendableChannels,
} from "discord.js";
import { config, required } from "./config.js";
import { candidateButtons, candidateEmbed, ticker, watchlistEmbed } from "./embed.js";
import { analyze, scan, type ScanResult } from "./scanner.js";
import { trackedWallets } from "./smartmoney.js";
import { isWatchSpike, resolveToken, watchlist, watchStatuses } from "./watchlist.js";

const token = required("DISCORD_TOKEN");
const clientId = required("DISCORD_CLIENT_ID");
const alertChannelId = required("ALERT_CHANNEL_ID");

const lastAlerted = new Map<string, number>();
const isCoolingDown = (mint: string) =>
  Date.now() - (lastAlerted.get(mint) ?? 0) < config.alertCooldownMin * 60_000;

let lastScan: { at: Date; result: ScanResult } | null = null;
let scanning = false;

const commands = [
  new SlashCommandBuilder().setName("scan").setDescription("Run a scan now and post any alerts"),
  new SlashCommandBuilder()
    .setName("check")
    .setDescription("Analyze a Solana token's volume, safety and narrative")
    .addStringOption((o) => o.setName("mint").setDescription("Token mint address").setRequired(true)),
  new SlashCommandBuilder().setName("status").setDescription("Show the last scan's stats and current filters"),
  new SlashCommandBuilder()
    .setName("watchlist")
    .setDescription("Tokens checked for volume spikes and summarised every hour")
    .addSubcommand((s) =>
      s
        .setName("add")
        .setDescription("Add a token")
        .addStringOption((o) => o.setName("token").setDescription("Mint address (safest) or ticker").setRequired(true)),
    )
    .addSubcommand((s) =>
      s
        .setName("remove")
        .setDescription("Remove a token")
        .addStringOption((o) => o.setName("token").setDescription("Mint address or ticker").setRequired(true)),
    )
    .addSubcommand((s) => s.setName("show").setDescription("Show every watched token's volume right now")),
].map((c) => c.toJSON());

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

async function alertChannel(): Promise<SendableChannels> {
  const ch = await client.channels.fetch(alertChannelId);
  if (!ch?.isSendable()) throw new Error(`ALERT_CHANNEL_ID ${alertChannelId} is not a text channel the bot can post in`);
  return ch;
}

async function watchChannel(): Promise<SendableChannels> {
  if (!config.watchlistChannelId) return alertChannel();
  const ch = await client.channels.fetch(config.watchlistChannelId);
  if (!ch?.isSendable()) throw new Error(`WATCHLIST_CHANNEL_ID ${config.watchlistChannelId} is not a text channel the bot can post in`);
  return ch;
}

/** Message options for an alert: the configured ping, the embed and its buttons. */
function alertMessage(embed: EmbedBuilder, mint: string) {
  return {
    content: config.alertMention || undefined,
    embeds: [embed],
    components: [candidateButtons(mint)],
    allowedMentions: { parse: ["everyone" as const, "roles" as const] },
  };
}

const watchAlerted = new Map<string, number>();
let watchChecking = false;

/** Post a full analysis for any watched token whose volume just spiked (once per cooldown). */
async function checkWatchSpikes() {
  if (watchChecking || !watchlist.size()) return;
  watchChecking = true;
  try {
    for (const { item, signal } of await watchStatuses()) {
      if (!signal || !isWatchSpike(signal)) continue;
      if (Date.now() - (watchAlerted.get(item.mint) ?? 0) < config.alertCooldownMin * 60_000) continue;
      watchAlerted.set(item.mint, Date.now());
      const c = await analyze(item.mint);
      if (c) await (await watchChannel()).send(alertMessage(candidateEmbed(c, "👀🔥 Watchlist spike"), item.mint));
    }
  } catch (err) {
    console.error("[watchlist] spike check failed:", err);
  } finally {
    watchChecking = false;
  }
}

async function postWatchReport() {
  if (!watchlist.size()) return;
  try {
    await (await watchChannel()).send({ embeds: [watchlistEmbed(await watchStatuses())] });
  } catch (err) {
    console.error("[watchlist] report failed:", err);
  }
}

async function runScan(): Promise<ScanResult | null> {
  if (scanning) return null;
  scanning = true;
  try {
    const result = await scan(config, isCoolingDown);
    lastScan = { at: new Date(), result };
    console.log(
      `[scan] ${result.scanned} pairs, ${result.spiking} spiking, ${result.alerts.length} alerts`,
      result.rejected,
    );
    if (result.alerts.length) {
      const ch = await alertChannel();
      for (const c of result.alerts) {
        lastAlerted.set(c.pair.baseToken.address, Date.now());
        await ch.send(alertMessage(candidateEmbed(c), c.pair.baseToken.address));
      }
    }
    return result;
  } catch (err) {
    console.error("[scan] failed:", err);
    return null;
  } finally {
    scanning = false;
  }
}

function scheduleScans() {
  const tick = async () => {
    await runScan();
    setTimeout(tick, config.scanIntervalSec * 1000);
  };
  void tick();
}

async function handleWatchlist(i: ChatInputCommandInteraction) {
  const sub = i.options.getSubcommand();
  if (sub === "show") {
    await i.deferReply();
    await i.editReply({ embeds: [watchlistEmbed(await watchStatuses(), "👀 Watchlist")] });
    return;
  }
  const query = i.options.getString("token", true);
  if (sub === "remove") {
    const found = watchlist.find(query);
    const removed = found && watchlist.remove(found.mint);
    await i.reply(removed ? `Removed **${ticker(removed.symbol)}** from the watchlist.` : `\`${query}\` isn't on the watchlist.`);
    return;
  }
  // add
  await i.deferReply();
  const pair = await resolveToken(query);
  if (!pair) {
    await i.editReply(`Couldn't find a Solana token for \`${query}\`. Try its mint address.`);
    return;
  }
  const { address: mint, symbol, name } = pair.baseToken;
  if (watchlist.has(mint)) {
    await i.editReply(`**${ticker(symbol)}** is already on the watchlist.`);
    return;
  }
  watchlist.add({ mint, symbol, name, addedBy: i.user.username, addedAt: Date.now() });
  const mc = pair.marketCap ?? pair.fdv ?? 0;
  await i.editReply(
    `Added **${ticker(symbol)}** (${name}) — MC $${Math.round(mc).toLocaleString()}\n\`${mint}\`\n` +
      (query.trim() === mint ? "" : "⚠️ Matched by ticker — check the mint above is the coin you meant.\n") +
      `Watching ${watchlist.size()} token(s). Spikes alert right away; a report posts every ${config.watchReportMin} min.`,
  );
}

async function handleCommand(i: ChatInputCommandInteraction) {
  if (i.commandName === "scan") {
    await i.deferReply();
    const r = await runScan();
    await i.editReply(
      r
        ? `Scanned ${r.scanned} pairs · ${r.spiking} spiking · **${r.alerts.length} alert(s)** posted to <#${alertChannelId}>`
        : "A scan is already running (or just failed — check the logs).",
    );
  } else if (i.commandName === "check") {
    await i.deferReply();
    const mint = i.options.getString("mint", true).trim();
    const c = await analyze(mint);
    await i.editReply(
      c
        ? { embeds: [candidateEmbed(c, "🔎 Check")], components: [candidateButtons(c.pair.baseToken.address)] }
        : "No Solana DEX pair found for that mint.",
    );
  } else if (i.commandName === "watchlist") {
    await handleWatchlist(i);
  } else if (i.commandName === "status") {
    const r = lastScan?.result;
    const f = config;
    await i.reply({
      ephemeral: true,
      content: [
        r
          ? `**Last scan** <t:${Math.floor(lastScan!.at.getTime() / 1000)}:R>: ${r.scanned} pairs, ${r.spiking} spiking, ${r.alerts.length} alerts\nFiltered: ${Object.entries(r.rejected).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`
          : "No scan yet.",
        `**Filters:** 1h vol ≥ $${f.minVolumeH1Usd.toLocaleString()}, spike ≥ ${f.minSpikeRatio}×, liq ≥ $${f.minLiquidityUsd.toLocaleString()}, MC $${f.minMarketCapUsd.toLocaleString()}–$${f.maxMarketCapUsd.toLocaleString()}, buys ≥ ${f.minBuyRatio * 100}%, narrative ≥ ${f.narrativeEnabled ? f.minNarrativeScore : "off"}`,
        `**Watchlist:** ${watchlist.size()} tokens · spike at ${f.watchSpikeRatio}× and $${f.watchMinVolumeH1Usd.toLocaleString()}/h · report every ${f.watchReportMin} min`,
        `**Smart money:** ${trackedWallets.size} wallets tracked · confirm at ${f.smartMinBuyers}+ buyers${f.smartBypassNarrative ? " (bypasses narrative)" : ""}${f.smartBlockOnExit ? " · blocks coins they're exiting" : ""}`,
      ].join("\n"),
    });
  }
}

const refreshing = new Set<string>();

async function handleButton(i: ButtonInteraction) {
  const [action, mint] = i.customId.split(":");
  if (action === "ca") {
    // Bots can't write to the clipboard: reply with the bare address so it's one tap/triple-click to copy.
    await i.reply({ content: mint, ephemeral: true });
  } else if (action === "delete") {
    const isOwnCheck = i.message.interactionMetadata?.user.id === i.user.id;
    if (!isOwnCheck && !i.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
      await i.reply({ content: "You need the Manage Messages permission to delete alerts.", ephemeral: true });
      return;
    }
    await i.deferUpdate();
    await i.message.delete();
  } else if (action === "refresh") {
    // One refresh per token at a time, so button spam can't fire parallel paid narrative calls.
    if (refreshing.has(mint)) {
      await i.reply({ content: "Already refreshing this token…", ephemeral: true });
      return;
    }
    refreshing.add(mint);
    try {
      await i.deferUpdate();
      const c = await analyze(mint);
      if (!c) {
        await i.followUp({ content: "No Solana DEX pair found for that mint anymore.", ephemeral: true });
        return;
      }
      // Keep the original title prefix ("🚨 Volume spike", "🔎 Check", …); embed titles are "<prefix>: $TICKER — name".
      const title = i.message.embeds[0]?.title?.split(": $")[0];
      await i.editReply({ embeds: [candidateEmbed(c, title)], components: [candidateButtons(mint)] });
    } finally {
      refreshing.delete(mint);
    }
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  const rest = new REST().setToken(token);
  const route = config.discordGuildId
    ? Routes.applicationGuildCommands(clientId, config.discordGuildId) // instant in one server
    : Routes.applicationCommands(clientId); // global: can take up to an hour to appear
  try {
    await rest.put(route, { body: commands });
    console.log(`Registered ${commands.length} slash commands`);
  } catch (err) {
    console.error(
      "Failed to register slash commands — check DISCORD_CLIENT_ID and DISCORD_GUILD_ID in .env, " +
        "and that the bot was invited with the applications.commands scope:",
      (err as Error).message,
    );
  }
  scheduleScans();
  setInterval(checkWatchSpikes, config.watchCheckSec * 1000);
  if (config.watchReportMin > 0) setInterval(postWatchReport, config.watchReportMin * 60_000);
});

client.on(Events.InteractionCreate, async (i) => {
  if (i.isButton()) {
    try {
      await handleButton(i);
    } catch (err) {
      console.error(`[button ${i.customId}] failed:`, err);
      const msg = { content: "Something went wrong — check the bot logs.", ephemeral: true };
      await (i.deferred || i.replied ? i.followUp(msg) : i.reply(msg)).catch(() => {});
    }
    return;
  }
  if (!i.isChatInputCommand()) return;
  try {
    await handleCommand(i);
  } catch (err) {
    console.error(`[/${i.commandName}] failed:`, err);
    const msg = "Something went wrong — check the bot logs.";
    if (i.deferred || i.replied) await i.editReply(msg).catch(() => {});
    else await i.reply({ content: msg, ephemeral: true }).catch(() => {});
  }
});

// Network drops (Wi-Fi, sleep, Discord gateway hiccups) surface as errors; discord.js reconnects on
// its own as long as they're handled, so log them instead of letting them crash the process.
const NETWORK_ERRORS = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EPIPE"]);
client.on(Events.Error, (err) => console.error("[discord] client error:", err.message));
client.on(Events.ShardError, (err) => console.error("[discord] connection error (will reconnect):", err.message));
client.on(Events.ShardReconnecting, () => console.log("[discord] reconnecting…"));
client.on(Events.ShardResume, () => console.log("[discord] reconnected"));
process.on("unhandledRejection", (err) => console.error("[process] unhandled rejection:", err));
process.on("uncaughtException", (err: NodeJS.ErrnoException) => {
  if (err.code && NETWORK_ERRORS.has(err.code)) {
    console.error(`[process] network error ${err.code}, continuing:`, err.message);
    return;
  }
  console.error("[process] fatal error:", err);
  process.exit(1); // unknown state: exit so the host (or restart loop) starts a fresh process
});

// Hosts send SIGTERM on redeploy/stop: disconnect cleanly so the old instance doesn't linger.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    console.log(`${sig} received, shutting down`);
    await client.destroy();
    process.exit(0);
  });
}

await client.login(token);
