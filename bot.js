// ============================================================================
// 01 | Node.js imports
// ============================================================================
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// ============================================================================
// 02 | Configuration and input validation
//     Credentials come from the environment; never log or persist the token.
// ============================================================================
const splitIds = value => [...new Set((value || '').split(',').map(s => s.trim()).filter(Boolean))];

function loadConfig(env = process.env) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channels = splitIds(env.DISCORD_CHANNEL_IDS);
  const steamIds = splitIds(env.STEAM_IDS);
  const commandUsers = splitIds(env.DISCOUNT_COMMAND_USER_IDS);
  const country = (env.STEAM_COUNTRY || 'ph').toLowerCase();
  const delay = Number(env.REQUEST_DELAY_MS || 2000);
  if (!token || token === 'YOUR_BOT_TOKEN') throw new Error('Set DISCORD_BOT_TOKEN in .env.');
  if (!channels.length || channels.some(id => !/^\d{17,20}$/.test(id))) throw new Error('Provide Discord channel IDs.');
  if (!steamIds.length || steamIds.some(id => !/^\d{17}$/.test(id))) throw new Error('Provide SteamID64 values (17 digits).');
  if (commandUsers.some(id => !/^\d{17,20}$/.test(id))) throw new Error('Invalid command user IDs.');
  if (!/^[a-z]{2}$/.test(country)) throw new Error('STEAM_COUNTRY must be a two-letter country code.');
  if (!Number.isFinite(delay) || delay < 1000) throw new Error('REQUEST_DELAY_MS must be at least 1000.');
  return { token, channels, steamIds, country, delay, commandUsers,
    notifyExisting: /^true$/i.test(env.NOTIFY_EXISTING_SALES || ''),
    stateFile: env.STATE_FILE || './data/state.json' };
}

// ============================================================================
// 03 | HTTP transport and error handling
//     Fixed API origins, request timeouts and no automatic redirects.
// ============================================================================
class HttpError extends Error {
  constructor(status, service) { super(`${service} returned HTTP ${status}`); this.status = status; }
}

async function getJson(url, service) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (!response.ok) throw new HttpError(response.status, service);
  return response.json();
}

// ============================================================================
// 04 | Steam API integration and response validation
// ============================================================================
export async function getWishlist(steamId) {
  const url = new URL('https://api.steampowered.com/IWishlistService/GetWishlist/v1/');
  url.searchParams.set('steamid', steamId);
  const data = await getJson(url, 'Steam wishlist');
  if (!Array.isArray(data?.response?.items)) {
    throw new Error('Wishlist is unavailable or private; leaving saved state unchanged.');
  }
  if (data.response.items.some(item => !Number.isSafeInteger(Number(item?.appid)) || Number(item.appid) <= 0)) {
    throw new Error('Unexpected Steam wishlist item data.');
  }
  return [...new Set(data.response.items.map(item => String(item.appid)))];
}

export async function getPrice(appId, country) {
  const url = new URL('https://store.steampowered.com/api/appdetails');
  url.searchParams.set('appids', appId);
  url.searchParams.set('cc', country);
  url.searchParams.set('l', 'english');
  const response = await getJson(url, 'Steam Store');
  const data = response?.[appId]?.data;
  if (response?.[appId]?.success !== true || !data || typeof data.name !== 'string') return null;
  const price = data.price_overview;
  // Missing prices (unreleased, region-unavailable, free-to-play) are not treated as a sale ending.
  if (!price || !Number.isSafeInteger(price.initial) || !Number.isSafeInteger(price.final) ||
      price.initial <= 0 || price.final < 0 || price.final > price.initial ||
      !Number.isFinite(price.discount_percent) || price.discount_percent < 0 || price.discount_percent > 100 ||
      typeof price.currency !== 'string' || !/^[A-Z]{3}$/.test(price.currency)) return null;
  return { name: data.name, initial: price.initial, final: price.final, discount: price.discount_percent,
    currency: price.currency,
    originalFormatted: typeof price.initial_formatted === 'string' ? price.initial_formatted : null,
    saleFormatted: typeof price.final_formatted === 'string' ? price.final_formatted : null,
    headerImage: steamArtwork(data.header_image) };
}

// ============================================================================
// 05 | Sale detection and deduplication rules
// ============================================================================
export function shouldNotify(previous, current, { initialized, notifyExisting }) {
  if (current.discount <= 0 || current.final >= current.initial) return false;
  if (!previous) return initialized || notifyExisting;
  if (previous.currency !== current.currency) return false; // Region/currency change establishes a new baseline.
  return previous.discount <= 0 || previous.final >= previous.initial ||
    current.final < previous.final || current.discount > previous.discount;
}

// ============================================================================
// 06 | Persistent notification state
//     Store observations only; preserve corrupt files and use atomic writes.
// ============================================================================
export async function loadState(path) {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (state.version !== 1 || typeof state.channels !== 'object' || !state.channels ||
        Array.isArray(state.channels)) throw new Error('Invalid state file');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, channels: {} };
    // Do not silently reset a corrupt state file and spam Discord.
    throw new Error('Could not read notification state; restore or repair state.json first.');
  }
}

export async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, path);
}

// ============================================================================
// 07 | Discord notification presentation and artwork validation
//     Embed trusted HTTPS Steam CDN URLs; no image downloads by this service.
// ============================================================================
function displayPrice(price, formatted, currency) {
  return formatted || `${currency} ${(price / 100).toFixed(2)}`;
}

function steamArtwork(value) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        (host === 'steamstatic.com' || host.endsWith('.steamstatic.com') || host === 'steamcdn-a.akamaihd.net')) return url.href;
  } catch { /* Artwork is optional. */ }
  return null;
}

export function makeMessage(appId, price, previous, manual = false) {
  const url = `https://store.steampowered.com/app/${appId}/`;
  const artwork = steamArtwork(price.headerImage);
  const deeper = previous?.discount > 0 && previous.final < previous.initial;
  return { allowed_mentions: { parse: [] }, embeds: [{
    author: { name: manual ? 'STEAM WISHLIST | CURRENT DEAL' : deeper ? 'STEAM WISHLIST | PRICE DROP' : 'STEAM WISHLIST | SALE ALERT' },
    title: price.name.slice(0, 256), url, color: 0x75B022,
    description: `**${price.discount}% OFF**\n${manual ? 'Currently on sale in your wishlist.' : deeper ? 'The price has dropped even further.' : 'A game on your wishlist is now on sale!'}`,
    fields: [
      { name: 'Original price', value: `~~${displayPrice(price.initial, price.originalFormatted, price.currency).slice(0, 100)}~~`, inline: true },
      { name: 'Sale price', value: `**${displayPrice(price.final, price.saleFormatted, price.currency).slice(0, 100)}**`, inline: true },
      { name: 'You save', value: displayPrice(price.initial - price.final, null, price.currency), inline: true }
    ], footer: { text: 'Steam wishlist notifier · Regional prices may vary' }, timestamp: new Date().toISOString(),
    ...(artwork ? { image: { url: artwork } } : {})
    }], components: [{ type: 1, components: [{ type: 2, style: 5, label: 'View on Steam', url }] }] };
}

const DEALS_PER_MESSAGE = 5;
const COMPACT_THRESHOLD = 10;
const COMPACT_DESCRIPTION_LIMIT = 3900;

// Compact layout: one message per channel; attach the full list if needed.
const cleanLine = value => String(value).replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim();
const escapeMarkdown = value => cleanLine(value).replace(/[\\`*_~|\[\]<>]/g, '\\$&');

export function makeCompactMessage(deals) {
  const lines = deals.map(({ appId, price }) => {
    const name = escapeMarkdown(cleanLine(price.name).slice(0, 120));
    const sale = escapeMarkdown(cleanLine(displayPrice(price.final, price.saleFormatted, price.currency)).slice(0, 100));
    return `- **${name}** | **${price.discount}% OFF** | ${sale} | [Steam](https://store.steampowered.com/app/${appId}/)`;
  });
  const description = lines.join('\n');
  const overflow = description.length > COMPACT_DESCRIPTION_LIMIT;
  const message = { allowed_mentions: { parse: [] }, embeds: [{
    author: { name: 'STEAM WISHLIST | DISCOUNT ROUNDUP' },
    title: `${deals.length} games on sale`, color: 0x75B022,
    description: overflow ? 'The full list is attached below. Every deal includes its discount, sale price and Steam link.' : description,
    footer: { text: 'Steam wishlist notifier | Regional prices may vary' }, timestamp: new Date().toISOString()
  }] };
  if (overflow) message.file = { name: 'steam-wishlist-deals.txt', content: deals.map(({ appId, price }, index) =>
    `${index + 1}. ${cleanLine(price.name)} | ${price.discount}% OFF | ${cleanLine(displayPrice(price.final, price.saleFormatted, price.currency))}\nhttps://store.steampowered.com/app/${appId}/`).join('\n\n') };
  return message;
}

export function makeBatchMessage(deals) {
  const cards = deals.map(({ appId, price, previous, replay }) => makeMessage(appId, price, previous, replay));
  return {
    allowed_mentions: { parse: [] },
    embeds: cards.flatMap(card => card.embeds),
    components: [{ type: 1, components: cards.map((card, index) => ({
      ...card.components[0].components[0],
      label: `${index + 1}. ${deals[index].price.name}`.slice(0, 80)
    })) }]
  };
}

// ============================================================================
// 08 | Discord REST delivery and rate-limit handling
// ============================================================================
export async function sendDiscord(channelId, token, message) {
  const url = `https://discord.com/api/v10/channels/${channelId}/messages`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { file, ...payload } = message;
    const headers = { Authorization: `Bot ${token}` };
    let body;
    if (file) {
      body = new FormData();
      body.append('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file.name }] }));
      body.append('files[0]', new Blob([file.content], { type: 'text/plain;charset=utf-8' }), file.name);
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000), headers, body });
    if (response.ok) return;
    if (response.status === 429) {
      const data = await response.json().catch(() => ({}));
      const seconds = Number(data.retry_after);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) throw new HttpError(429, 'Discord');
      await sleep(Math.ceil(seconds * 1000) + 250);
      continue;
    }
    throw new HttpError(response.status, 'Discord');
  }
  throw new HttpError(429, 'Discord');
}

// ============================================================================
// 09 | Polling orchestration and per-channel delivery checkpoints
// ============================================================================
export async function poll(config, state, deps = { getWishlist, getPrice, sendDiscord, saveState, sleep }, manualChannel = null) {
  const appIds = new Set();
  const summary = { checked: 0, discounted: 0, alerts: 0, manualDelivered: 0, partial: false, rateLimited: false };
  let allWishlistsAvailable = true;
  let successfulWishlists = 0;
  for (const id of config.steamIds) {
    try {
      for (const appId of await deps.getWishlist(id)) appIds.add(appId);
      successfulWishlists++;
    } catch (error) {
      allWishlistsAvailable = false;
      summary.partial = true;
      console.warn(`Wishlist check failed: ${error.message}`);
      if (error.status === 429) { summary.rateLimited = true; return summary; }
    }
  }
  if (!successfulWishlists) return summary;
  for (const channel of config.channels) {
    const key = `${config.country}:${channel}`;
    state.channels[key] ??= { initialized: false, items: {} };
  }
  const pending = new Map(config.channels.map(channel => [channel, []]));
  async function flushDeals(channel) {
    const deals = pending.get(channel);
    if (!deals.length) return;
    pending.set(channel, []);
    const channelState = state.channels[`${config.country}:${channel}`];
    const compact = deals.length >= COMPACT_THRESHOLD;
    const size = compact ? deals.length : DEALS_PER_MESSAGE;
    for (let offset = 0; offset < deals.length; offset += size) {
      const group = deals.slice(offset, offset + size);
      try {
        await deps.sendDiscord(channel, config.token, compact ? makeCompactMessage(group) : makeBatchMessage(group));
      } catch {
        summary.partial = true;
        console.warn(`Discord batch delivery failed in ${channel}; prior observations retained.`);
        continue;
      }
      for (const deal of group) {
        channelState.items[deal.appId] = deal.price;
        summary.alerts++;
        if (deal.replay) summary.manualDelivered++;
      }
      await deps.saveState(config.stateFile, state);
    }
  }
  let checked = 0;
  for (const appId of appIds) {
    if (checked++) await deps.sleep(config.delay);
    let price;
    try { price = await deps.getPrice(appId, config.country); }
    catch (error) {
      console.warn(`Price check failed for ${appId}: ${error.message}`);
      summary.partial = true;
      if (error.status === 429) { allWishlistsAvailable = false; summary.rateLimited = true; break; }
      continue;
    }
    if (!price) continue;
    summary.checked++;
    if (price.discount > 0 && price.final < price.initial) summary.discounted++;
    for (const channel of config.channels) {
      const channelState = state.channels[`${config.country}:${channel}`];
      const previous = channelState.items[appId];
      // Manual results replay active deals only in the requesting channel.
      // Other channels retain the normal new-sale notification rules.
      const replay = channel === manualChannel && price.discount > 0 && price.final < price.initial;
      const notify = replay || shouldNotify(previous, price, { initialized: channelState.initialized, notifyExisting: config.notifyExisting });
      if (notify) {
        const batch = pending.get(channel);
        batch.push({ appId, price, previous, replay });
      } else {
        channelState.items[appId] = price;
      }
    }
  }
  for (const channel of config.channels) await flushDeals(channel);
  if (allWishlistsAvailable) {
    for (const channel of config.channels) {
      const channelState = state.channels[`${config.country}:${channel}`];
      for (const id of Object.keys(channelState.items)) if (!appIds.has(id)) delete channelState.items[id];
      channelState.initialized = true;
    }
  }
  await deps.saveState(config.stateFile, state);
  console.log(`Scan finished: ${appIds.size} wishlist games; ${checked} price requests.`);
  return summary;
}

// ============================================================================
// 10 | Shared scan coordinator, cooldown and rate-limit backoff
//      All triggers use one scan lock and a global cooldown.
// ============================================================================
export function createScanCoordinator(scan, now = Date.now) {
  let active = false, finishedAt = null, retryAt = 0;
  return {
      async run(manual = false, onStart = () => {}, manualChannel = null) {
      if (active) return { status: 'busy' };
        const due = Math.max(retryAt, finishedAt === null ? 0 : finishedAt + 15 * 60000);
      if (now() < due) return { status: 'cooldown', minutes: Math.ceil((due - now()) / 60000) };
      active = true;
      try {
        await onStart();
          const summary = await scan(manual ? manualChannel : null);
          if (summary.rateLimited) retryAt = now() + 60 * 60000;
        return { status: 'complete', summary };
      } finally { finishedAt = now(); active = false; }
    }
  };
}

// ============================================================================
// 11 | Daily scheduler (05:00 Philippine Time, UTC+08:00)
//      Persist the daily slot independently of manual scans and server timezone.
// ============================================================================
export function dailySlot(timestamp = Date.now()) {
  const local = new Date(timestamp + 8 * 60 * 60000);
  return local.getUTCHours() >= 5 ? local.toISOString().slice(0, 10) : null;
}

export async function runDailyScan(config, state, coordinator, now = Date.now, persist = saveState) {
  const slot = dailySlot(now());
  if (!slot || (state.lastDailySlot && state.lastDailySlot >= slot)) return { status: 'not-due' };
  return coordinator.run(false, async () => {
    // Checkpoint before sending requests so a restart cannot repeat the daily scan.
    const previous = state.lastDailySlot;
    state.lastDailySlot = slot;
    try { await persist(config.stateFile, state); }
    catch (error) {
      if (previous === undefined) delete state.lastDailySlot;
      else state.lastDailySlot = previous;
      throw error;
    }
  });
}

// ============================================================================
// 12 | Manual Discord command and access control
// ============================================================================
export async function handleDiscountCommand(message, config, coordinator) {
  if (message.author?.bot || !message.guildId || !config.channels.includes(message.channelId) ||
      !['!discount', '!discountcheck'].includes(message.content?.trim().toLowerCase())) return;
  const allowed = config.commandUsers.length ? config.commandUsers.includes(message.author.id) : message.member?.permissions.has('ManageGuild');
  if (!allowed) return;
  const reply = content => message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  let result;
  try {
    result = await coordinator.run(true, () => {}, message.channelId);
  } catch {
    return reply('The discount check failed. Please try again after the cooldown.');
  }
  if (result.status === 'busy') return reply('A wishlist scan is already running.');
  if (result.status === 'cooldown') return reply(`Please wait ${result.minutes} minute(s) before checking again.`);
  const { checked, discounted, manualDelivered, partial, rateLimited } = result.summary;
  if (manualDelivered > 0 && !partial && !rateLimited) return;
  return reply(`**Wishlist discount check**\nGames priced: ${checked}\nOn sale: ${discounted}\nDeals posted here: ${manualDelivered}${partial ? '\nSome checks or deliveries failed; counts are partial.' : ''}${rateLimited ? '\nSteam rate limit reached. Checks are paused for at least one hour.' : ''}`);
}

// ============================================================================
// 13 | Application lifecycle and graceful shutdown
// ============================================================================
async function main() {
  const config = loadConfig();
  const state = await loadState(config.stateFile);
  const coordinator = createScanCoordinator(manualChannel => poll(config, state, undefined, manualChannel));
  const { Client, GatewayIntentBits } = await import('discord.js');
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
  client.on('messageCreate', message => handleDiscountCommand(message, config, coordinator).catch(() => console.warn('Manual discount check failed.')));
  client.on('error', () => console.warn('Discord gateway connection error.'));
  await client.login(config.token);
  let stopping = false;
  const shutdown = new AbortController();
  const stop = () => { stopping = true; shutdown.abort(); client.destroy(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Steam wishlist notifier started; daily scan at 05:00 PHT; ${config.steamIds.length} wishlist(s), ${config.channels.length} channel(s), region ${config.country}.`);
  while (!stopping) {
    try { await runDailyScan(config, state, coordinator); }
    catch (error) { console.error(`Polling cycle failed: ${error.message}`); }
    if (!stopping) await sleep(30000, undefined, { signal: shutdown.signal }).catch(() => {});
  }
}

// ============================================================================
// 14 | Application entry point
// ============================================================================
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
