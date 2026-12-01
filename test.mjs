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
  const detail = invoke('catalog.track', { trackId: id });
  assert.equal(JSON.parse(detail.request.body).data[0].entity_id, '180308451');
  assert.equal(reply('catalog.track', detail, ok([item])).trackId, id);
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

const highHash = 'a'.repeat(32);
const losslessHash = 'b'.repeat(32);
const oggHash = 'c'.repeat(32);
const asset = (quality, hash, extname, filesize) => ({
  type: 'audio', album_audio_id: 180308451, quality, hash, status: 1, info: { extname, filesize },
});
const standard = asset('128', hash, 'mp3', 12000);
const hq = { ...asset('320', highHash, 'mp3', 33000), trans_param: { ogg_320_hash: oggHash, ogg_320_filesize: 31000 } };
const catalog = ok([{ ...standard, relate_goods: [hq, asset('flac', losslessHash, 'flac', 70000),
  asset('high', losslessHash, 'flac', 70000), asset('high', 'd'.repeat(32), 'mp3', 5000)] }]);

test('quality candidates match distinct files for this recording and reject incompatible containers', () => {
  const name = 'playback.qualities';
  const first = invoke(name, { trackId: id });
  assert.deepEqual(reply(name, first, catalog), ['standard', 'exhigh', 'lossless']);
  assert.deepEqual(reply(name, first, ok([standard])), ['standard']);
  assert.equal(reply(name, first, ok([{ ...standard, album_audio_id: 2 }])).error, 'NOT_FOUND');
  const resolve = invoke('playback.resolve', { trackId: id, quality: 'lossless' });
  assert.equal(reply('playback.resolve', resolve, ok([standard])).error, 'UNAVAILABLE');
});

test('guest playback reports the matched full recording and refuses previews and unrelated files', () => {
  const name = 'playback.resolve';
  const first = reply(name, invoke(name, { trackId: id, quality: 'lossless' }), catalog);
  assert.equal(JSON.parse(first.request.body).tracker_param.is_free_part, 0);
  const url = 'https://webfs.tx.kugou.com/test.mp3';
  const info = { ...standard.info, tracker_status: 1, tracker_type: 'full', tracker_url: [url] };
  const item = { ...standard, info };
  const result = reply(name, first, ok([item]));
  assert.equal(result.uri, url);
  assert.equal(result.quality, 'standard');
  assert.equal(result.cachePolicy, 'NO_STORE');
  for (const changed of [{ status: 0 }, { quality: 'flac' }, { hash: '1'.repeat(32) }, { album_audio_id: 2 },
    { info: { ...info, tracker_type: 'preview' } }, { info: { ...info, tracker_url: [], en_tracker_url: [url] } },
    { info: { ...info, tracker_url: ['https://webfs.kugou.com.example.org/test.mp3'] } }]) {
    assert.equal(reply(name, first, ok([{ ...item, ...changed }])).error, 'UNAVAILABLE');
  }
});

test('account playback verifies grants and labels the actual asset when the tracker silently downgrades', () => {
  const name = 'playback.resolve';
  const request = invoke(name, { trackId: id, quality: 'exhigh' }, configured);
  const first = reply(name, request, catalog, configured);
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
  const response = { status: 1, priv_status: 1, url: [url], extName: 'mp3', fileSize: 12000, hash };
  assert.equal(reply(name, third, response, configured).result.quality, 'standard');
  assert.equal(reply(name, third, { ...response, hash: highHash, fileSize: 33000 }, configured).result.quality, 'exhigh');
  const ogg = { ...response, extName: 'ogg', hash: oggHash, fileSize: 31000, url: [url.replace('.mp3', '.ogg')] };
  assert.equal(reply(name, third, ogg, configured).result.quality, 'exhigh');
  for (const change of [{ fileSize: 77 }, { hash: losslessHash }, { url: [url.replace('/full/', '/trial/')] }, { priv_status: 0 }]) {
    assert.equal(reply(name, third, { ...response, ...change }, configured).error, 'UNAVAILABLE');
  }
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
  const metadata = reply(liked, list, data, configured);
  assert.deepEqual(JSON.parse(metadata.request.body).data, [{ entity_id: '180308451' }]);
  const hydrated = reply(liked, metadata, ok([{ __status: 1, base: { album_audio_id: 180308451,
    songname: 'Song', album_id: 123, album_name: 'Release' }, audio_info: { hash },
    authors: [{ base: { author_id: 456, author_name: 'Artist' } }] }]), configured);
  assert.equal(hydrated.items[0].track.trackId, hash + ':123:180308451');
  assert.deepEqual(hydrated.items[0].track.artists, [{ name: 'Artist', artistId: '456' }]);
  assert.deepEqual(hydrated.items[0].track.album, { title: 'Release', albumId: '123' });
  assert.equal(reply(liked, metadata, ok([]), configured).items[0].track.trackId, id);
});

test('home retains its public sections when a personal recommendation is empty', () => {
  const home = 'feed.home';
  const first = invoke(home, { limit: 2 }, configured);
  const lists = reply(home, first, ok({ song_list: [] }), configured);
  const songs = reply(home, lists, ok({ special_list: [{ global_collection_id: 'collection_1', specialname: 'Playlist' }] }), configured);
  const row = { ori_audio_name: 'Song', album_audio_id: 180308451, hash: highHash,
    audio_info: { hash }, authors: [{ author_name: 'Artist', author_id: 456 }] };
  const page = reply(home, songs, ok([row]), configured);
  assert.equal(page.sections[0].items[0].playlist.playlistId, 'collection_1');
  assert.equal(page.sections[1].items[0].track.trackId, id);
  assert.equal(page.sections[1].items[0].track.artists[0].artistId, '456');
  assert.equal(invoke('feed.discover', { categoryId: 'songs', cursor: 'playlists/4/2' }).error, 'INVALID_RESPONSE');
});

test('album details combine the release count with its own metadata', () => {
  const name = 'album.get';
  const first = invoke(name, { albumId: '968143' });
  const second = reply(name, first, ok({ total: 10 }));
  const metadata = { album_id: 968143, album_name: '模特', authors: [{ author_name: '李荣浩', author_id: 93475 }] };
  const album = reply(name, second, ok([metadata]));
  assert.deepEqual([album.title, album.trackCount, album.artists[0].artistId], ['模特', 10, '93475']);
  assert.equal(reply(name, second, ok([{ ...metadata, album_id: 1 }])).error, 'NOT_FOUND');
});
