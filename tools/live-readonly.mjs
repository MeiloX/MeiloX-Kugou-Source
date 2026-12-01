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
    assert.ok(['gateway.kugou.com', 'lyrics.kugou.com'].includes(target.hostname));
    assert.equal(target.protocol, 'https:');
    assert.equal(target.searchParams.has('token'), false);
    const response = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(12000) });
    assert.ok(response.ok, operation + ' returned HTTP ' + response.status);
    const buffer = await response.arrayBuffer();
    assert.ok(buffer.byteLength <= 1024 * 1024, operation + ' exceeds the host response limit');
    value = plugin.onResponse(operation, { status: response.status, headers: {}, setCookies: [], body: Buffer.from(buffer).toString() }, value.state, context);
  }
  return value;
}

const page = await run('catalog.search', { query: '生日快乐', type: 'track', offset: 0, limit: 30 });
assert.ok(page.items?.length && page.items.every(item => item.type === 'track'));
const page2 = await run('catalog.search', { query: '生日快乐', cursor: page.nextCursor, limit: 30 });
assert.ok(page2.items?.length && page.items[0].track.trackId !== page2.items[0].track.trackId);
const id = '1a0643bdb4ff0cb75fd37796d12cc4cb:0:180308451';
const track = await run('catalog.track', { trackId: id });
assert.equal(track.trackId, id);
assert.ok(track.durationMs > 0);
const qualities = await run('playback.qualities', { trackId: id });
assert.ok(qualities.includes('standard'));
const audio = await run('playback.resolve', { trackId: id, quality: 'standard' });
assert.equal(audio.quality, 'standard');
const media = await fetch(audio.uri, { headers: { Range: 'bytes=0-1023' }, redirect: 'error', signal: AbortSignal.timeout(12000) });
assert.equal(media.status, 206);
assert.match(media.headers.get('content-type') || '', /^audio\//i);
assert.equal((await media.arrayBuffer()).byteLength, 1024);

const lyrics = await run('lyrics.get', { trackId: '8e10d8825dde03bcabbde13e5a4150d2:67026620:477417208' });
assert.match(lyrics.text, /\[\d+:\d+/);
const playlistId = 'collection_3_1863870844_4_0';
const playlist = await run('playlist.get', { playlistId });
assert.equal(playlist.playlistId, playlistId);
const tracks = await run('playlist.tracks', { playlistId, limit: 3, offset: 0 });
assert.ok(tracks.items?.length > 0);
console.log('Public search, catalog, audio bytes, timed lyrics and playlist checks passed.');
