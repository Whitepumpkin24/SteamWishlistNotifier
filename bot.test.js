import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldNotify, poll, makeMessage, createScanCoordinator, handleDiscountCommand, dailySlot, runDailyScan } from './bot.js';

const normal = { name: 'Test Game', currency: 'PHP', initial: 100000, final: 100000, discount: 0 };
const sale = { ...normal, final: 50000, discount: 50 };
const deeper = { ...normal, final: 25000, discount: 75 };

test('alerts on new discounts and deeper reductions, not unchanged prices', () => {
  const opts = { initialized: true, notifyExisting: false };
  assert.equal(shouldNotify(normal, sale, opts), true);
  assert.equal(shouldNotify(sale, sale, opts), false);
  assert.equal(shouldNotify(sale, deeper, opts), true);
  assert.equal(shouldNotify(sale, normal, opts), false);
  assert.equal(shouldNotify(null, sale, { initialized: false, notifyExisting: false }), false);
  assert.equal(shouldNotify(null, sale, { initialized: false, notifyExisting: true }), true);
  assert.equal(shouldNotify(sale, { ...deeper, currency: 'USD' }, opts), false);
});

test('duplicate wishlist games are scanned once; channels are independently retried', async () => {
  const config = { steamIds: ['one', 'two'], channels: ['c1', 'c2'], country: 'ph', token: 'mock',
    delay: 1000, notifyExisting: false, stateFile: 'mock' };
  const state = { version: 1, channels: {} };
  let price = normal, failC2 = false, requests = 0;
  const sent = [];
  const deps = {
    getWishlist: async () => ['123'], getPrice: async () => { requests++; return price; },
    sendDiscord: async channel => { if (channel === 'c2' && failC2) throw Error('mock failure'); sent.push(channel); },
    saveState: async () => {}, sleep: async () => {}
  };
  await poll(config, state, deps);
  assert.equal(requests, 1); assert.deepEqual(sent, []);
  price = sale; failC2 = true;
  await poll(config, state, deps); assert.deepEqual(sent, ['c1']);
  failC2 = false;
  await poll(config, state, deps); assert.deepEqual(sent, ['c1', 'c2']);
  await poll(config, state, deps); assert.deepEqual(sent, ['c1', 'c2']);
  price = normal; await poll(config, state, deps);
  price = sale; await poll(config, state, deps); assert.deepEqual(sent, ['c1', 'c2', 'c1', 'c2']);
});

test('unavailable wishlist does not discard historical observations', async () => {
  const config = { steamIds: ['one'], channels: ['c1'], country: 'ph', token: 'mock', stateFile: 'mock' };
  const state = { version: 1, channels: { 'ph:c1': { initialized: true, items: { '123': sale } } } };
  await poll(config, state, { getWishlist: async () => { throw Error('private'); }, saveState: async () => {} });
  assert.equal(state.channels['ph:c1'].items['123'].discount, 50);
});

test('Discord embeds contain Steam link, rate and no mentions', () => {
  const image = 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/123/header.jpg';
  const message = makeMessage('123', { ...sale, headerImage: image });
  assert.equal(message.embeds[0].url, 'https://store.steampowered.com/app/123/');
  assert.match(message.embeds[0].description, /50% OFF/);
  assert.equal(message.embeds[0].image.url, image);
  assert.equal(message.embeds[0].fields[0].value, '~~PHP 1000.00~~');
  assert.equal(message.embeds[0].fields[1].value, '**PHP 500.00**');
  assert.equal(message.embeds[0].fields[2].value, 'PHP 500.00');
  assert.deepEqual(message.components[0].components[0], { type: 2, style: 5, label: 'View on Steam', url: message.embeds[0].url });
  assert.deepEqual(message.allowed_mentions.parse, []);
});

test('deeper sale has a distinct heading; invalid artwork is omitted', () => {
  const message = makeMessage('123', { ...deeper, headerImage: 'https://example.com/header.jpg' }, sale);
  assert.match(message.embeds[0].author.name, /PRICE DROP/);
  assert.equal(message.embeds[0].image, undefined);
});

test('manual and scheduled scans share one lock and cooldown', async () => {
  let time = 0, release;
  const coordinator = createScanCoordinator(() => new Promise(resolve => { release = resolve; }), () => time);
  const first = coordinator.run();
  assert.equal((await coordinator.run(true)).status, 'busy');
  await Promise.resolve();
  release({ rateLimited: true });
  assert.equal((await first).status, 'complete');
  time = 16 * 60000;
  assert.equal((await coordinator.run(true)).minutes, 44);
  time = 60 * 60000;
  const second = coordinator.run(true);
  await Promise.resolve();
  release({ rateLimited: false });
  await second;
  assert.equal((await coordinator.run()).minutes, 15);
  assert.equal((await coordinator.run(true)).minutes, 15);
});

test('daily schedule uses Philippine time, independent of host timezone', () => {
  assert.equal(dailySlot(Date.parse('2026-11-29T20:59:59Z')), null);
  assert.equal(dailySlot(Date.parse('2026-11-29T21:00:00Z')), '2026-11-30');
  assert.equal(dailySlot(Date.parse('2026-11-30T15:59:59Z')), '2026-11-30');
  assert.equal(dailySlot(Date.parse('2026-11-30T16:00:00Z')), null);
  assert.equal(dailySlot(Date.parse('2026-11-30T21:00:00Z')), '2026-12-01');
});

test('daily scan persists its slot, catches up after downtime and does not repeat', async () => {
  let time = Date.parse('2026-11-29T20:59:00Z'), scans = 0, saved;
  const state = { version: 1, channels: {} };
  const config = { stateFile: 'mock' };
  const persist = async (_path, value) => { saved = structuredClone(value); };
  const clock = () => time;
  const scan = async () => { scans++; return { rateLimited: false }; };
  const coordinator = createScanCoordinator(scan, clock);
  assert.equal((await runDailyScan(config, state, coordinator, clock, persist)).status, 'not-due');
  time = Date.parse('2026-11-29T21:00:00Z');
  assert.equal((await runDailyScan(config, state, coordinator, clock, persist)).status, 'complete');
  assert.equal(saved.lastDailySlot, '2026-11-30');
  time += 3600000;
  const restarted = createScanCoordinator(scan, clock);
  assert.equal((await runDailyScan(config, saved, restarted, clock, persist)).status, 'not-due');
  assert.equal(scans, 1);
  time = Date.parse('2026-12-01T00:00:00Z');
  assert.equal((await runDailyScan(config, saved, restarted, clock, persist)).status, 'complete');
  assert.equal(scans, 2);
  assert.equal(saved.lastDailySlot, '2026-12-01');
});

test('manual command ignores bots, other channels and unauthorized users', async () => {
  const replies = [];
  let calls = 0;
  const config = { channels: ['c1'], commandUsers: ['u1'] };
  const coordinator = { run: async (manual, _start, channel) => { assert.equal(manual, true); assert.equal(channel, 'c1'); calls++; return { status: 'complete', summary: { checked: 3, discounted: 1, manualDelivered: 1 } }; } };
  const msg = { author: { id: 'u1', bot: false }, channelId: 'c1', guildId: 'g1', content: '!discount', reply: async payload => replies.push(payload) };
  await handleDiscountCommand({ ...msg, channelId: 'c2' }, config, coordinator);
  await handleDiscountCommand({ ...msg, author: { id: 'u2' } }, config, coordinator);
  await handleDiscountCommand({ ...msg, author: { id: 'u1', bot: true } }, config, coordinator);
  assert.equal(calls, 0);
  await handleDiscountCommand(msg, config, coordinator);
  assert.equal(calls, 1);
  assert.equal(replies.length, 0); // Successful deals themselves are the response.
  await handleDiscountCommand({ ...msg, content: '!discountcheck' }, config, coordinator);
  assert.equal(calls, 2);
});

test('manual replay includes unchanged and new deals only once in requesting channel', async () => {
  const config = { steamIds: ['one'], channels: ['c1', 'c2'], country: 'ph', token: 'mock', delay: 1000, notifyExisting: false, stateFile: 'mock' };
  const state = { version: 1, channels: { 'ph:c1': { initialized: true, items: { '123': sale, '456': normal } }, 'ph:c2': { initialized: true, items: { '123': sale, '456': normal } } } };
  const sent = [];
  const deps = { getWishlist: async () => ['123', '456', '789'], getPrice: async id => id === '789' ? normal : sale,
    sendDiscord: async (channel, _token, message) => sent.push([channel, message.embeds.map(embed => embed.url), message.embeds[0].author.name]), saveState: async () => {}, sleep: async () => {} };
  const result = await poll(config, state, deps, 'c1');
  assert.equal(result.manualDelivered, 2);
  assert.equal(result.discounted, 2);
  assert.deepEqual(sent.map(item => item[0]), ['c1', 'c2']);
  assert.equal(sent[0][1].length, 2);
  assert.equal(sent[1][1].length, 1);
  assert.match(sent[0][2], /CURRENT DEAL/);
  sent.length = 0;
  await poll(config, state, deps);
  assert.equal(sent.length, 0);
});

test('large deal lists use one compact message for both manual and automatic scans', async () => {
  const config = { steamIds: ['one'], channels: ['c1'], country: 'ph', token: 'mock', delay: 1000, notifyExisting: true, stateFile: 'mock' };
  const state = { version: 1, channels: {} };
  const messages = [];
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const deps = { getWishlist: async () => ids, getPrice: async () => sale, sendDiscord: async (_channel, _token, message) => messages.push(message), saveState: async () => {}, sleep: async () => {} };
  await poll(config, state, deps, 'c1');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].embeds[0].title, '12 games on sale');
  assert.equal(messages[0].embeds[0].image, undefined);
  for (const id of ids) assert.ok(messages[0].embeds[0].description.includes(`/app/${id}/`));
  messages.length = 0;
  await poll(config, { version: 1, channels: {} }, deps);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].embeds[0].title, '12 games on sale');
  messages.length = 0;
  await poll(config, { version: 1, channels: {} }, { ...deps, getWishlist: async () => ids.slice(0, 9) }, 'c1');
  assert.deepEqual(messages.map(message => message.embeds.length), [5, 4]);
  messages.length = 0;
  const many = Array.from({ length: 100 }, (_, i) => String(i + 1));
  await poll(config, { version: 1, channels: {} }, { ...deps, getWishlist: async () => many }, 'c1');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].file.name, 'steam-wishlist-deals.txt');
  for (const id of many) assert.ok(messages[0].file.content.includes(`/app/${id}/`));
});
