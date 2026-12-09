# Solana Volume Bot

A Discord bot that watches Solana memecoins for abnormal volume, drops tokens that fail RugCheck, and asks Claude (with web search) whether each coin has a real narrative behind it. Coins that pass every stage get posted as alerts.

**Pipeline** (every `SCAN_INTERVAL_SEC`):
1. **Discover** — GeckoTerminal trending + new pools, DexScreener latest profiles + boosts
2. **Volume spike** — last-hour volume vs. the token's own hourly average (age-adjusted), 5m acceleration, buy ratio, pool turnover
3. **Safety** — RugCheck: drop tokens with any "danger" risk or a high risk score
4. **Manipulation check** — catches rug setups that pass RugCheck: many top holders with near-identical balances (supply split across one party's wallets), a flood of sub-$5 bot buys (fake buy count), several wallets dumping the same $ amount within a couple of minutes, volume far beyond what the liquidity pool can support (a fake chart: established coins trade ~0–2× their pool per hour), and a pump.fun bonding curve bought out in a handful of buys. 2+ red flags = dropped; 1 = warning on the alert.
5. **Smart money** — checks recent trades for the wallets in `data/tracked-wallets.json` (copy `data/tracked-wallets.example.json` to start; your real list is gitignored). If 2+ are net buying, the coin is "confirmed": it jumps to the top and alerts even with a weak narrative. If 2+ are net selling, it's dropped.
6. **Narrative** — Claude searches X/news for the ticker and scores it 0–10, flagging copycats and fake socials

### Updating the wallet list
Replace `data/tracked-wallets.json` with a fresh export from your wallet tracker (the `trackedWalletAddress` / `groups` format works as-is) and restart the bot. The trade feed only covers each coin's last ~300 trades above a minimum size, which is usually the last 15–60 minutes.

## Setup
1. Create an app at https://discord.com/developers/applications, add a Bot, copy its token.
2. Invite it: OAuth2 > URL Generator > scopes `bot` + `applications.commands`, permissions *Send Messages* + *Embed Links*.
3. `cp .env.example .env` and fill it in.
4. `npm install`
5. `npm run dry-run` to test a scan in the terminal, then `npm start`.

## Commands
- `/scan` — run a scan now
- `/check mint:<address>` — full report on any token, ignoring filters
- `/status` — last scan stats and which filters removed what
- `/watchlist add token:<mint or ticker>` — watch a token. It's checked every minute and gets a full alert (safety, manipulation, smart money, narrative) as soon as its volume spikes; a summary of all watched tokens posts every hour. Tickers aren't unique on Solana, so the bot picks the highest market cap match and shows the mint to confirm — mint addresses are safest.
- `/watchlist remove token:<mint or ticker>` / `/watchlist show`

Every token alert and `/check` result has buttons: **Copy CA** (sends you the bare mint, visible only to you), **Refresh** (re-runs the full analysis and updates the message in place), and **Delete** (needs *Manage Messages*, or you ran the `/check`).

The watchlist is saved to `data/watchlist.json` (gitignored; see `data/watchlist.example.json` for the format). On Railway, the filesystem resets on each deploy, so attach a volume at `/app/data` to keep it.

## Tuning
Filters live in `.env`. Run `/status` to see what's being filtered out. If you get too few alerts, lower `MIN_SPIKE_RATIO` or `MIN_VOLUME_H1_USD`. If you get too many, raise them or `MIN_NARRATIVE_SCORE`.

To use Gemini (Google Search grounding) instead of Claude, set `NARRATIVE_PROVIDER=gemini` and `GEMINI_API_KEY`; `NARRATIVE_MODEL` defaults to `gemini-3.5-flash`.

Each narrative check is one LLM request with a few web searches, cached per token for 3 hours. It only runs on tokens that already passed the volume and safety filters.

*Not financial advice. Volume spikes are also how pump-and-dumps look.*

## Deploy 24/7 on Railway
The repo includes a `Dockerfile` and `railway.json` (always restart, 1 replica). The bot makes only outbound connections, so it doesn't need a public URL or port.

1. Sign up at https://railway.com (the Hobby plan is about $5/mo).
2. Install the CLI and log in:
   ```bash
   brew install railway
   railway login
   ```
3. From this folder, create a project and deploy:
   ```bash
   railway init
   railway up
   ```
4. In the Railway dashboard, go to your service > **Variables** > **Raw Editor** and paste the contents of your `.env`. Railway redeploys automatically. `.env` is never uploaded because it's in `.gitignore`/`.dockerignore`.
5. Check **Deployments > Logs** for `Logged in as ...` and `[scan] ...` lines.

To update the bot later, run `railway up` again. For automatic deploys on every git push, connect a GitHub repo under the service's **Settings > Source** instead.

**Run only one instance at a time.** If the bot is also running locally, every alert gets posted twice.
