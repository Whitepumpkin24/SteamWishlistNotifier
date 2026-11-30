# Steam Wishlist Notifier

A lightweight JavaScript Discord notification service that periodically checks public Steam wishlists and sends discount alerts to one or more configured Discord channels. It runs in Docker with discord.js for the manual command and uses REST for sale notifications.

## What it sends

- An alert when a wishlisted game starts a sale or becomes cheaper during a sale.
- Modern green-accent Discord embeds with official game artwork when available, a bold discount, crossed-out original price, current regional price, savings and a clickable View on Steam button.
- Distinct sale alert and price drop headings for new and deepening discounts.
- Artwork comes from the Steam Store appdetails response (`data.header_image`). Only HTTPS URLs on approved Steam CDN hosts are embedded; if unavailable or invalid, the notification is sent without artwork. Discord displays the image directly, so the bot does not download or store game banners.
- Separate delivery tracking for each channel. Identical games across your wishlists are checked only once.
- No repeat automatic alerts for unchanged discounts. When a sale ends, the next sale can trigger a new alert.
- For 1–9 deals, group up to five detailed game cards per message. For 10 or more, send one compact notification without artwork, listing every game's name, discount, sale price and Steam link. Oversized lists attach the complete text file to that same message. Applies to both scheduled alerts and manual scans.

The supplied configuration sets `NOTIFY_EXISTING_SALES=true` to notify about discounts already active on the first scan. Set it to `false` if you prefer a silent baseline. Newly added wishlist games on sale are notified after the baseline is established.

## 1. Prepare Steam and Discord

1. In Steam profile privacy settings, make your wishlist accessible to the public (game details visibility must permit it). Private wishlists are not supported; the app does not use Steam cookies or passwords.
2. Obtain your 17-digit SteamID64. If your profile URL uses `/profiles/7656...`, use that number. If it uses a custom name, use Steam's account/profile information to obtain the numeric ID.
3. Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications), or use an existing bot you control. Invite it to the intended server with the bot scope and only the permissions needed: View Channel, Send Messages, Embed Links and Attach Files in each target channel.
4. Enable Discord Developer Mode and copy the target channel IDs (right-click the channel → Copy Channel ID).
5. In the bot's Developer Portal settings, enable **Message Content Intent** for `!discountcheck`. Enable only the intents needed; no member or presence intent is required.
6. Copy `.env.example` to `.env`, then edit it locally. Never post your bot token or commit `.env` to GitHub.

## 2. Configuration

```dotenv
DISCORD_BOT_TOKEN=your_bot_token_here
DISCORD_CHANNEL_IDS=123456789012345678,234567890123456789
DISCOUNT_COMMAND_USER_IDS=
STEAM_IDS=76561198000000000
STEAM_COUNTRY=ph
# Automatic scan: 05:00 Philippine Time (UTC+08:00)
REQUEST_DELAY_MS=2000
NOTIFY_EXISTING_SALES=true
```

Separate multiple SteamID64s and Discord channels with commas. All selected wishlists are combined, and alerts are sent to every selected channel. `STEAM_COUNTRY=ph` requests Philippine regional Steam pricing; use your Steam Store country code if different. Store prices can differ by region and may be unavailable for some games.

### Manual command: `!discount` (alias `!discountcheck`)

Use either command in a configured notification channel to request an immediate scan. Every currently discounted wishlist game is posted in the requesting channel, including previously announced games. Other notification channels receive only newly detected discounts. Automatic scans remain deduplicated. A global 15-minute cooldown after any completed scan prevents spam; manual and scheduled scans cannot overlap. A manual scan does not reset the 05:00 daily schedule; if the daily scan is due during cooldown, it waits until eligible. Only members with Manage Server permission can trigger it by default; optionally set `DISCOUNT_COMMAND_USER_IDS` to specific authorized Discord user IDs. If Steam returns HTTP 429, all scan triggers wait at least 60 minutes before retrying.

### Daily schedule

Automatic scans run once per Philippine calendar day at 05:00 (UTC+08:00), regardless of the Docker host's timezone. If the bot starts after 05:00 and has not attempted today's scan, it catches up once. The attempted date is saved in the state volume so restarting does not trigger another automatic scan that day. A failed daily attempt is not repeated automatically that day; use the manual command when eligible. Discounts that start and end between scans can be missed. The former `CHECK_INTERVAL_MINUTES` setting is no longer used.

## 3. Run on your Docker host

Put the project folder on your Oracle Cloud server or another Docker host, then enter the folder:

```sh
cp .env.example .env
# Edit .env with your Steam IDs, Discord token and channel IDs before starting.
docker compose up -d --build
docker compose logs -f steam-wishlist-notifier
```

Stop or update:

```sh
docker compose down
docker compose up -d --build
```

The named Docker volume `wishlist-data` retains alert history and the daily scan date across container restarts and rebuilds. Do not remove that volume if you want to retain deduplication history. Only run one instance for a given wishlist/channel set. Long wishlists take longer because requests are deliberately spaced out. Docker logs are rotated.

## 4. API notes and troubleshooting

- Wishlist discovery uses the Steam Web API `IWishlistService/GetWishlist/v1` with a public SteamID64. No Steam API key is used for this method.
- Regional prices use Steam's Store `api/appdetails` endpoint. This Store API is not formally supported as a public Steamworks API and can change or rate-limit requests. Invalid/private responses are skipped, preserving state.
- Review the [Steam Web API Terms of Use](https://steamcommunity.com/dev/apiterms) and the [Steam Subscriber Agreement](https://store.steampowered.com/subscriber_agreement/) before deployment. The published 100,000 daily Web API call limit does not establish a safe limit for the separate Store endpoint. Steam's agreement has broad automation restrictions; this unofficial Store polling integration is not guaranteed to be authorized. Keep notifications opt-in and stop if Valve objects or access is restricted.
- Discord alerts use the official Discord REST message API. The manual prefix command uses the Discord gateway with Message Content Intent enabled.
- If Discord notifications fail, check the token, channel IDs and the bot's channel permissions. Failed delivery is retried on a later scan without marking that channel as notified.
- Persistent state minimizes duplicates, but a crash after Discord accepts a message and before state is saved can still cause one repeat alert. A timeout may also leave delivery uncertain.
- Do not reduce request spacing aggressively or run several instances against a large wishlist. If Steam returns rate limits, the bot stops the price scan; the next automatic attempt is the following day.

## 5. Source layout and tests

| File | Purpose |
| --- | --- |
| `bot.js` | Steam API requests, sale detection, Discord notifications and persistent state |
| `bot.test.js` | Mocked regression tests for discount transitions and deduplication |
| `Dockerfile` | Non-root Node.js container image |
| `compose.yaml` | Container configuration and durable state volume |
| `.env.example` | Configuration template (no real secrets) |

Run the tests locally with Node.js 22 or newer:

```sh
npm test
```
