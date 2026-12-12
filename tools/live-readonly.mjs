// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const plugin = vm.runInNewContext(readFileSync(new URL('../index.js', import.meta.url), 'utf8') + '\n;sourcePlugin', {});
const context = { apiVersion: 2, config: {}, storage: {}, device: { installationId: randomBytes(16).toString('hex') } };

async function run(operation, params) {
  let value = plugin[operation](params, context);
  for (let hop = 0; value?.request; hop++) {
    assert.ok(hop < 4, 'Exceeded the host request budget');
    const { url, method, headers, body } = value.request;
    const target = new URL(url);
    assert.ok(['gateway.kugou.com', 'lyrics.kugou.com', 'www.kugou.com'].includes(target.hostname));
    assert.equal(target.protocol, 'https:');
    assert.ok([...target.searchParams].every(([key, value]) => !/^(?:token|vip_?token)$/i.test(key) || value === ''),
      'Public requests must not carry an account token');
    assert.ok(!Object.keys(headers || {}).some(key => /^(cookie|authorization)$/i.test(key)));
    if (body) JSON.parse(body, (key, value) => {
      if (/^(?:token|vip_?token)$/i.test(key)) assert.ok(value === '', 'Expected an empty guest token');
      return value;
    });
    const response = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(12000) });
    assert.ok(response.ok, operation + ' returned HTTP ' + response.status);
    const buffer = await response.arrayBuffer();
    assert.ok(buffer.byteLength <= 1024 * 1024, operation + ' exceeds the host response limit');
    value = plugin.onResponse(operation, { status: response.status, headers: {}, setCookies: [], body: Buffer.from(buffer).toString() }, value.state, context);
  }
  return value;
}

async function openItem(item) {
  const key = item.type + 'Id';
  const id = item[item.type][key];
  const op = item.type === 'track' ? 'catalog.track' : item.type + '.get';
  assert.equal((await run(op, { [key]: id }))?.[key], id, op);
}

async function audioHeader(trackId, quality) {
  const audio = await run('playback.resolve', { trackId, quality });
  assert.equal(audio.quality, quality);
  assert.match(audio.uri, /^https:\/\/webfs(?:\.[a-z0-9-]+)?\.kugou\.com\//i);
  const response = await fetch(audio.uri, {
    headers: { Range: 'bytes=0-1023' }, redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  assert.equal(response.status, 206);
  const contentType = response.headers.get('content-type') || '';
  assert.ok(/^audio\//i.test(contentType) || (audio.mimeType === 'audio/flac' && contentType === 'application/octet-stream'));
  assert.equal(response.headers.get('content-range'), 'bytes 0-1023/' + audio.contentLength);
  const head = Buffer.from(await response.arrayBuffer());
  assert.equal(head.length, 1024);
  if (audio.mimeType === 'audio/mpeg') {
    assert.ok(head.toString('ascii', 0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0));
  } else if (audio.mimeType === 'audio/flac') {
    assert.equal(head.toString('ascii', 0, 4), 'fLaC');
    assert.equal(head[4] & 0x7f, 0, 'Expected FLAC STREAMINFO');
    assert.equal(head.readUIntBE(5, 3), 34);
  } else assert.fail('Unexpected format for this recording: ' + audio.mimeType);
  return { head, audio };
}

const home = await run('feed.home', { limit: 6 });
for (const type of ['track', 'playlist']) {
  const item = home.sections.flatMap(s => s.items).find(it => it.type === type);
  assert.ok(item, 'Missing home feed ' + type);
  await openItem(item);
}
const discovery = await run('feed.discover', { limit: 6 });
assert.ok(discovery.categories?.length >= 4);
for (const category of discovery.categories) {
  const result = await run('feed.discover', { categoryId: category.id, limit: 6 });
  const first = result.sections?.flatMap(section => section.items)[0];
  assert.ok(first, category.id);
  await openItem(first);
  if (result.hasMore) {
    const next = await run('feed.discover', { categoryId: category.id, cursor: result.nextCursor, limit: 6 });
    assert.ok(next.sections?.length && next.nextCursor !== result.nextCursor);
  }
}

const daily = await run('feature.invoke', { feature: 'discovery', action: 'dailySongs' });
assert.ok(daily.result?.tracks?.length);
await openItem({ type: 'track', track: daily.result.tracks[0] });
const rankings = await run('feature.invoke', { feature: 'discovery', action: 'topLists' });
const chart = rankings.result.list[0];
assert.ok(chart.id.startsWith('rank:'));
const ranking = await run('playlist.tracks', { playlistId: chart.id, limit: 3 });
assert.ok(ranking.items.length && ranking.hasMore);
await openItem({ type: 'track', track: ranking.items[0] });
const linked = await run('links.resolve', { url: 'https://www.kugou.com/song/g19iab.html' });
assert.equal(linked.contentRef?.contentId, 'de537cda881e830385edaf2f6738695a:968143:32112459');

const page = await run('catalog.search', { query: '生日快乐', type: 'track', offset: 0, limit: 30 });
assert.ok(page.items?.length && page.items.every(item => item.type === 'track'));
const page2 = await run('catalog.search', { query: '生日快乐', cursor: page.nextCursor, limit: 30 });
assert.ok(page2.items?.length && page.items[0].track.trackId !== page2.items[0].track.trackId);
const id = '1a0643bdb4ff0cb75fd37796d12cc4cb:0:180308451';
const track = await run('catalog.track', { trackId: id });
assert.equal(track.trackId, id);
assert.ok(track.durationMs > 0);
const qualities = await run('playback.qualities', { trackId: id });
assert.deepEqual(Array.from(qualities), ['standard']);
assert.equal((await run('playback.resolve', { trackId: id, quality: 'exhigh' })).error, 'UNAVAILABLE');
await audioHeader(id, 'standard');

const songPage = await run('catalog.search', { query: '李白', type: 'track', limit: 30 });
const song = songPage.items.map(item => item.track).find(item => item.title === '李白' && item.album?.albumId === '968143');
assert.ok(song?.artists.some(artist => artist.artistId === '93475'));
for (const [type, query] of [['album', '模特'], ['artist', '李荣浩'], ['playlist', '华语']]) {
  const results = await run('catalog.search', { type, query, limit: 10 });
  assert.ok(results.items?.length && results.items.every(item => item.type === type), 'Search failed for ' + type);
  await openItem(results.items[0]);
}
const restricted = await run('playback.resolve', { trackId: song.trackId, quality: 'standard' });
if (restricted.error) assert.equal(restricted.error, 'AUTH_REQUIRED');
else assert.equal(restricted.quality, 'standard');
const discussion = await run('feature.invoke', { feature: 'social', action: 'comments',
  parameters: { contentType: 'track', contentId: song.trackId, pageSize: 5, sortType: 'recommended' } });
assert.ok(discussion.result?.comments?.length && discussion.result.totalCount > 0);
const artistId = '93475', albumId = song.album.albumId;
assert.equal((await run('artist.get', { artistId })).name, '李荣浩');
assert.equal((await run('album.get', { albumId })).title, '模特');
for (const [op, params] of [['artist.tracks', { artistId }], ['album.tracks', { albumId }]]) {
  const songs = await run(op, { ...params, limit: 30 });
  assert.ok(songs.items?.some(item => item.trackId === song.trackId), op + ' lost the original recording');
}

const leiSongs = await run('artist.tracks', { artistId: '188174', limit: 30 });
const clip = leiSongs.items.find(item => item.title.includes('17秒片段'));
assert.ok(clip, 'Expected the Lei Jun recording without an album cover');
const cover = await fetch(clip.artworkUrl, { headers: { Range: 'bytes=0-31' }, signal: AbortSignal.timeout(12000) });
assert.ok(cover.ok);
assert.match(cover.headers.get('content-type') || '', /^image\//);
assert.deepEqual(Array.from(new Uint8Array(await cover.arrayBuffer()).slice(0, 3)), [0xff, 0xd8, 0xff]);
const batchIds = [song.trackId, clip.trackId, id];
assert.deepEqual(Array.from(await run('catalog.tracks', { trackIds: batchIds }), track => track.trackId), batchIds);

const anthem = 'e66c7b83424d799bab8df2941a53cf0e:2065738:104978588';
const tiers = ['standard', 'exhigh', 'lossless', 'hires'];
assert.deepEqual(Array.from(await run('playback.qualities', { trackId: anthem })), tiers);
const hashes = new Set();
for (const tier of tiers) {
  const { audio, head } = await audioHeader(anthem, tier);
  assert.equal(audio.mimeType, ['lossless', 'hires'].includes(tier) ? 'audio/flac' : 'audio/mpeg');
  assert.match(audio.contentId, /^[0-9a-f]{32}$/);
  hashes.add(audio.contentId);
  if (tier === 'hires') {
    const sampleRate = head.readUIntBE(18, 3) >>> 4;
    const bitsPerSample = (((head[20] & 1) << 4) | (head[21] >>> 4)) + 1;
    assert.ok(sampleRate > 48000 || bitsPerSample > 16, 'Expected a high-resolution FLAC stream');
    console.log(`Hi-Res FLAC: ${sampleRate} Hz, ${bitsPerSample} bits per sample.`);
  }
}
assert.equal(hashes.size, tiers.length);

const lyrics = await run('lyrics.get', { trackId: '8e10d8825dde03bcabbde13e5a4150d2:67026620:477417208' });
assert.match(lyrics.text, /\[\d+:\d+/);
const playlistId = 'collection_3_1863870844_4_0';
const playlist = await run('playlist.get', { playlistId });
assert.equal(playlist.playlistId, playlistId);
const tracks = await run('playlist.tracks', { playlistId, limit: 3, offset: 0 });
assert.ok(tracks.items?.length > 0);
console.log('Public feeds, catalog navigation, playback tiers, timed lyrics and playlists passed.');
