// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const rootFile = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const manifest = JSON.parse(rootFile('manifest.json'));
const plugin = vm.runInNewContext(rootFile('index.js') + '\n;sourcePlugin', {});
const context = { apiVersion: 2, device: { installationId: 'test-install' }, config: {}, storage: {} };
const configured = { ...context, config: { cookie: 'userid=42; token=test-token; kg_dfid=test-device' } };
const hash = '1a0643bdb4ff0cb75fd37796d12cc4cb';
const id = hash + ':0:180308451';
const ok = data => ({ status: 1, error_code: 0, data });
const profile = { userid: 42, nickname: 'Test account' };
const clone = value => JSON.parse(JSON.stringify(value));

function invoke(name, params = {}, ctx = context) {
  return clone(plugin[name](params, ctx));
}
function reply(name, previous, data, ctx = context) {
  assert.ok(previous.request);
  const response = { status: 200, body: JSON.stringify(data), setCookies: [], headers: {} };
  return clone(plugin.onResponse(name, response, previous.state, ctx));
}
function login(action, parameters = {}, ctx = context) {
  return invoke('feature.invoke', { feature: 'login', action, parameters }, ctx);
}

test('manifest and exported capabilities agree', () => {
  assert.deepEqual(Object.keys(plugin).filter(name => name !== 'onResponse').sort(), manifest.capabilities.slice().sort());
  assert.equal(manifest.version, JSON.parse(rootFile('package.json')).version);
});

test('search and detail preserve the same release and advance past missing files', () => {
  const search = 'catalog.search';
  const row = { FileHash: hash.toUpperCase(), SongName: '测试', SingerName: '演唱者', MixSongID: 180308451, Duration: 123 };
  const first = invoke(search, { query: '测试', offset: 0, limit: 2 });
  const page = reply(search, first, ok({ total: 5, lists: [{}, row] }));
  assert.equal(page.items[0].track.trackId, id);
  assert.equal(page.items[0].track.durationMs, 123000);
  assert.equal(page.nextCursor, '2');
  const ensemble = { ...row, SongName: '音'.repeat(999) + '🎵',
    Singers: Array.from({ length: 51 }, (_, i) => ({ name: i + '歌手', id: i + 1 })) };
  const longCredit = reply(search, first, ok({ total: 1, lists: [ensemble] })).items[0].track;
  assert.equal(longCredit.artists.length, 50);
  assert.equal(longCredit.title, '音'.repeat(999));
  const next = invoke(search, { query: '测试', cursor: '2', limit: 2 });
  assert.equal(new URL(next.request.url).searchParams.get('page'), '2');
  const empty = reply(search, next, ok({ total: 5, lists: [{}, {}] }));
  assert.equal(empty.hostEffect.type, 'source.continue');
  const last = invoke(search, { query: '测试', cursor: '2', limit: 2,
    $continuation: { state: empty.continuation, effect: { ok: true } } });
  assert.equal(new URL(last.request.url).searchParams.get('page'), '3');
  assert.equal(reply(search, last, ok({ total: 5, lists: [row] })).hasMore, false);

  const item = { __status: 1, base: { album_audio_id: '180308451', songname: '测试', author_name: '演唱者' },
    audio_info: { hash, timelength: 123000, hash_flac: 'a'.repeat(32) } };
  for (const name of ['catalog.track', 'playback.qualities']) {
    const request = invoke(name, { trackId: id });
    assert.equal(JSON.parse(request.request.body).data[0].entity_id, '180308451');
    const result = reply(name, request, ok([item]));
    if (name === 'catalog.track') assert.equal(result.trackId, id);
    else assert.deepEqual(result, ['standard', 'lossless']);
  }
  assert.equal(invoke('catalog.track', { trackId: 'unknown' }).error, 'NOT_FOUND');
});

test('lyrics match the recording and decode the returned UTF-8 LRC', () => {
  const name = 'lyrics.get';
  const first = invoke(name, { trackId: id });
  assert.equal(new URL(first.request.url).searchParams.get('hash'), hash);
  assert.equal(reply(name, first, { status: 200, candidates: [] }), null);
  const second = reply(name, first, { status: 200, candidates: [{ id: '123', accesskey: 'lyrics-key' }] });
  const line = '[00:01.00]星光 🎵';
  const content = Buffer.from(line, 'utf8').toString('base64');
  assert.deepEqual(reply(name, second, { status: 200, content }), { text: line });
  assert.equal(reply(name, second, { status: 200, content: '/w==' }).error, 'INVALID_RESPONSE');
});

test('web login verifies the same identity, saves its device session and preserves logout', () => {
  const start = login('webLogin');
  const effect = start.result.hostEffect;
  assert.equal(effect.type, 'web.auth');
  assert.equal(new URL(effect.parameters.url).searchParams.get('appid'), '3116');
  const resumed = { state: start.result.continuation, effect: { ok: true, result: { cookies: {
    KuGoo: 'a_id=3116&KugooID=42&t=test-token', kg_mid: 'web-mid', kg_dfid: 'web-dfid'
  } } } };
  const verify = login('webLogin', { $continuation: resumed });
  const verifiedUrl = new URL(verify.request.url);
  assert.equal(verifiedUrl.hostname, 'gateway.kugou.com');
  assert.equal(verifiedUrl.searchParams.get('mid'), 'web-mid');
  assert.equal(verifiedUrl.searchParams.get('dfid'), 'web-dfid');
  assert.equal(reply('feature.invoke', verify, ok({ ...profile, userid: 43 })).error, 'AUTH_EXPIRED');
  assert.equal(reply('feature.invoke', verify, { status: 0, error_code: 20018 }).error, 'AUTH_EXPIRED');
  const self = { nickname: 'Test account', gender: 1, fans: 2, follows: 5, rtime: 1500000000 };
  assert.equal(reply('feature.invoke', verify, ok({ ...self, uid: 43 })).error, 'AUTH_EXPIRED');
  assert.equal(reply('feature.invoke', verify, ok({ ...self, userid: 42, uid: 43 })).error, 'AUTH_EXPIRED');
  assert.equal(reply('feature.invoke', verify, ok({})).error, 'INVALID_RESPONSE');
  const success = reply('feature.invoke', verify, ok(self));
  assert.deepEqual(success.result, { authenticated: true, accountId: '42', displayName: 'Test account' });
  const web = { ...context, storage: success.storage };
  const result = reply('account.get', invoke('account.get', {}, web), ok(profile), web);
  assert.equal(result.result.accountId, '42');
  const accountRequest = invoke('account.get', {}, web);
  assert.deepEqual(reply('account.get', accountRequest, ok(self), web).result, result.result);
  const stateRequest = login('sessionState', {}, web);
  assert.deepEqual(reply('feature.invoke', stateRequest, ok(self), web).result,
    { authenticated: true, kind: 'web', accountId: '42', displayName: 'Test account' });
  assert.equal(login('webLogin', { $continuation: { ...resumed, effect: { ok: false, code: 'CANCELLED' } } }).error, 'CANCELLED');
  const loggedOut = login('logout', {}, configured);
  assert.deepEqual(invoke('account.get', {}, { ...configured, storage: loggedOut.storage }), { result: null });
  const conflicting = { ...context, config: { cookie: 'userid=17; KuGoo=a_id=3116&KugooID=42&t=sample' } };
  assert.deepEqual(invoke('account.get', {}, conflicting), { result: null });
});

test('guest playback accepts only the authorized full resource of the requested quality', () => {
  const name = 'playback.resolve';
  const first = invoke(name, { trackId: id, quality: 'standard' });
  assert.equal(JSON.parse(first.request.body).tracker_param.is_free_part, 0);
  const url = 'https://webfs.tx.kugou.com/test.mp3';
  const info = { tracker_status: 1, tracker_type: 'full', extname: 'mp3', tracker_url: [url] };
  const item = { quality: '128', status: 1, hash, info };
  const result = reply(name, first, ok([item]));
  assert.equal(result.uri, url);
  assert.equal(result.cachePolicy, 'NO_STORE');
  for (const changed of [{ status: 0 }, { quality: '320' },
    { info: { ...info, tracker_type: 'preview' } }, { info: { ...info, tracker_url: [], en_tracker_url: [url] } },
    { info: { ...info, tracker_url: ['https://webfs.kugou.com.example.org/test.mp3'] } }]) {
    assert.equal(reply(name, first, ok([{ ...item, ...changed }])).error, 'UNAVAILABLE');
  }
});

test('signed-in playback requires account and track grants before accepting the tracker result', () => {
  const name = 'playback.resolve';
  const first = invoke(name, { trackId: id, quality: 'exhigh' }, configured);
  assert.equal(new URL(first.request.url).pathname, '/v1/user_verify');
  assert.equal(reply(name, first, { status: 0, error_code: 35005 }, configured).error, 'AUTH_EXPIRED');
  assert.equal(reply(name, first, ok({}), configured).error, 'UNAVAILABLE');
  const second = reply(name, first, ok({ auth: 'user-grant' }), configured);
  assert.equal(new URL(second.request.url).searchParams.get('authorization'), 'user-grant');
  assert.equal(reply(name, second, ok({ auth: 'track-grant' }), configured).error, 'UNAVAILABLE');
  const third = reply(name, second, ok({ auth: 'track-grant', open_time: 1790000000 }), configured);
  assert.equal(new URL(third.request.url).searchParams.get('auth'), 'track-grant');
  assert.equal(new URL(third.request.url).searchParams.get('quality'), '320');
  const url = 'https://webfs.kugou.com/v3/' + hash + '/yp/full/ap3116_qu320_test.mp3';
  const response = { status: 1, priv_status: 1, url: [url], extName: 'mp3', fileSize: 12345, hash };
  assert.equal(reply(name, third, response, configured).result.quality, 'exhigh');
  assert.equal(reply(name, third, { ...response, url: [url.replace('/full/', '/trial/')] }, configured).error, 'UNAVAILABLE');
  assert.equal(reply(name, third, { ...response, priv_status: 0 }, configured).error, 'UNAVAILABLE');
  assert.equal(reply(name, third, response, context).error, 'AUTH_EXPIRED');
});

test('cloud playlists are owner-scoped, with separate public and private track requests', () => {
  const op = 'library.createdPlaylists';
  assert.equal(invoke(op).error, 'AUTH_REQUIRED');
  const first = invoke(op, { limit: 1 }, configured);
  const rows = [{ type: 1, name: 'Saved', global_collection_id: 'public' },
    { type: 0, listid: 7, name: 'Private', is_pri: 1 }];
  const page = reply(op, first, ok({ info: rows, userid: 42 }), configured);
  const privateId = page.items[0].playlist.playlistId;
  assert.equal(privateId, 'cloud:42:7:0');
  assert.equal(invoke('playlist.tracks', { playlistId: privateId }).error, 'AUTH_REQUIRED');
  assert.equal(reply(op, first, ok({ info: rows, userid: 43 }), configured).error, 'AUTH_EXPIRED');
  const owner = invoke('playlist.tracks', { playlistId: privateId }, configured);
  assert.equal(JSON.parse(owner.request.body).listid, 7);
  const publicList = invoke('playlist.tracks', { playlistId: 'collection_3_1863870844_4_0' }, configured);
  assert.equal(new URL(publicList.request.url).searchParams.has('token'), false);

  const liked = 'library.likedTracks';
  const index = invoke(liked, { limit: 1 }, configured);
  const list = reply(liked, index, ok({ userid: 42, info: [{ type: 0, listid: 3, is_def: 2 }] }), configured);
  const data = ok({ count: 2, info: [{ hash, album_audio_id: 180308451, filename: 'Artist - Song.mp3' }] });
  assert.equal(reply(liked, list, data, configured).items[0].track.trackId, id);
});
