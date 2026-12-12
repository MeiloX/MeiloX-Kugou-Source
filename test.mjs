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
  const alternate = 'a'.repeat(32);
  const savedId = alternate + ':123:180308451';
  const saved = invoke('catalog.track', { trackId: savedId });
  const release = { ...item, base: { ...item.base, album_id: 123 } };
  for (const encoding of ['hash_320', 'hash_flac', 'hash_high', 'hash_super']) {
    const linked = { ...release, audio_info: { hash, [encoding]: alternate.toUpperCase() } };
    assert.equal(reply('catalog.track', saved, ok([linked])).trackId, savedId);
  }
  const withoutAlbum = reply('catalog.track', saved, ok([item]));
  assert.equal(withoutAlbum.trackId, savedId);
  assert.equal(withoutAlbum.album.albumId, '123');
  for (const unrelated of [
    [{ ...item, audio_info: { hash } }], [{ ...release, base: { ...release.base, album_id: 456 } }],
    [{ ...release, base: { ...release.base, album_audio_id: 1 } }],
    [{ ...release, album_info: { album_id: 456 } }],
    [{ ...release, audio_info: { hash, unlisted_hash: alternate } }], [release, release],
  ]) assert.equal(reply('catalog.track', saved, ok(unrelated)), null);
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
  const check = invoke('account.get', {}, web);
  for (const [code, error] of [[500, 'UNAVAILABLE'], [20017, 'AUTH_EXPIRED'], [20018, 'AUTH_EXPIRED'], [20028, 'VERIFICATION_REQUIRED']]) {
    assert.deepEqual(reply('account.get', check, { status: 0, error_code: code }, web), { error });
  }
  assert.deepEqual(clone(plugin.onResponse('account.get', { status: 403 }, check.state, web)), { error: 'PERMISSION_DENIED' });
  const readAccount = data => {
    const checked = reply('account.get', invoke('account.get', {}, web), ok(data), web);
    return reply('account.get', checked, ok({}), web).result;
  };
  assert.equal(readAccount(profile).accountId, '42');
  assert.deepEqual(readAccount(self), readAccount(profile));
  const stateRequest = login('sessionState', {}, web);
  assert.deepEqual(reply('feature.invoke', stateRequest, ok(self), web).result,
    { authenticated: true, kind: 'web', accountId: '42', displayName: 'Test account' });
  assert.equal(login('webLogin', { $continuation: { ...resumed, effect: { ok: false, code: 'CANCELLED' } } }).error, 'CANCELLED');
  const loggedOut = login('logout', {}, configured);
  assert.deepEqual(invoke('account.get', {}, { ...configured, storage: loggedOut.storage }), { result: null });
  const conflicting = { ...context, config: { cookie: 'userid=17; KuGoo=a_id=3116&KugooID=42&t=sample' } };
  assert.deepEqual(invoke('account.get', {}, conflicting), { result: null });
});

test('account and profile badges reflect current KuGou Concept and main-site memberships', () => {
  const account = 'account.get', feature = 'feature.invoke';
  const requests = [
    [account, invoke(account, {}, configured)],
    ...['accountProfile', 'accountDetail'].map(action => [feature, invoke(feature,
      { feature: 'account', action, parameters: { userId: '42' } }, configured)]),
  ];
  const main = { userid: 42, is_vip: 1, vip_type: 6, user_type: 13, y_type: 2 };
  const concept = { busi_type: 'concept', product_type: 'svip', is_vip: 1, is_paid_vip: 0, y_type: 0 };
  const data = (primary, products = []) => ({ main_vip: { 42: primary }, busi_vip: { 42: products } });
  for (const [name, initial] of requests) {
    const frame = reply(name, initial, ok(profile), configured);
    assert.equal(frame.request.errorResponse, true);
    assert.equal(new URL(frame.request.url).pathname, '/v2/batch_union_vipinfo');
    assert.deepEqual(JSON.parse(frame.request.body).useridlist, [42]);
    assert.doesNotMatch(JSON.stringify(frame.request), /test-token/);
    const getProfile = result => result.profile ?? result;
    for (const [fields, label] of [
      [data(main, [concept]), '概念版VIP'],
      [data(main, [{ ...concept, y_type: 1 }]), '年费概念版VIP'],
      [data(main, [{ ...concept, is_vip: 0, vip_end_time: '2020-01-01 00:00:00' }]), '年费豪华VIP'],
      [data({ ...main, user_type: 21, user_y_type: 21 }), '年费超级VIP'],
      [data({ ...main, user_type: 21 }), '超级VIP'],
      [data({ ...main, y_type: 0 }), '豪华VIP'],
      [data({ is_vip: 0, m_type: 1, y_type: 1 }), '年费音乐包'],
      [data({ is_vip: 0, m_type: 1 }), '音乐包'],
    ]) {
      const { membership } = getProfile(reply(name, frame, ok(fields), configured).result);
      assert.equal(membership.label, label);
      assert.match(membership.iconUrl, /^https:\/\/webvoobssdl\.kugou\.com\/[\da-f]{32}\.png$/);
    }
    const imageBase = 'https://imgessl.kugou.com/h5_pic/';
    for (const [fields, label, url] of [
      [{ svip_level: 2, y_type: 0 }, '豪华VIP Lv.2', imageBase + '20220803100047203901.png'],
      [{ svip_level: '3' }, '年费豪华VIP Lv.3', imageBase + '20220803100245869708.png'],
      [{ user_type: 21, svip_level: 6 }, '超级VIP Lv.6', imageBase + '20220803100927771567.png'],
      [{ user_type: 21, user_y_type: 21, svip_level: 8 }, '年费超级VIP Lv.8', imageBase + '20220804164709585157.png'],
      [{ svip_level: 9, y_type: 0 }, '豪华VIP Lv.9', 'https://webvoobssdl.kugou.com/81acddb7c4859049cf6df64c5b6fa065.png'],
      [{ svip_level: 12 }, '年费豪华VIP Lv.9', 'https://webvoobssdl.kugou.com/c2a913a2c982b6aa8d4edd1e60025eb1.png'],
      [{ svip_level: -1 }, '年费豪华VIP', 'https://webvoobssdl.kugou.com/825541137d60ec26bdf4a3d7bcdd51b2.png'],
    ]) {
      assert.deepEqual(getProfile(reply(name, frame, ok(data({ ...main, ...fields })), configured).result).membership,
        { label, iconUrl: url });
    }
    for (const fields of [data({ ...main, is_vip: 0, svip_level: 5 }), data({ ...main, userid: 43 }),
      data(null, [{ ...concept, userid: 43 }, { ...concept, product_type: 'tvip' }]),
      { main_vip: { 43: main }, busi_vip: { 43: [concept] } }]) {
      assert.equal(getProfile(reply(name, frame, ok(fields), configured).result).membership, undefined);
    }
    const original = getProfile(frame.state.result);
    for (const unavailable of [{ error: 'TIMEOUT' }, { status: 401 }, { status: 200, body: '{' }]) {
      assert.deepEqual(getProfile(clone(plugin.onResponse(name, unavailable, frame.state, configured)).result), original);
    }
    assert.equal(plugin.onResponse(name, { status: 200 }, frame.state, context).error, 'CANCELLED');
  }
});

test('web recovery reuses the isolated profile, pins its owner and opens the login form at most once', () => {
  // An unmarked, previously saved web session and its unrelated storage survive an upgrade.
  const saved = { ...context, storage: { ...login('logout').storage, history: 'existing-history',
    session: JSON.stringify({ userid: '42', token: 'previous-token' }) } };
  const start = login('webLogin', {}, saved);
  const home = start.result.hostEffect.parameters;
  assert.equal(home.url, 'https://m.kugou.com/index.php?aflogin=true');
  assert.equal(home.allowEmptyCookies, true);
  assert.doesNotMatch(JSON.stringify(start.result), /previous-token/);
  const resume = (effect, result, ctx = saved) => login('webLogin', { $continuation: {
    state: effect.result.continuation, effect: { ok: true, result: { cookies: result } } } }, ctx);
  const fresh = { KuGoo: 'a_id=3116&KugooID=42&t=fresh-token', kg_dfid: 'fresh-device' };
  const other = { KuGoo: 'a_id=3116&KugooID=43&t=other-token' };
  const verify = resume(start, fresh);
  assert.equal(new URL(verify.request.url).pathname, '/v3/get_my_info');
  assert.equal(verify.storage, undefined);
  const accept = frame => {
    const accepted = reply('feature.invoke', frame, ok(profile), saved);
    assert.equal(accepted.result.accountId, '42');
    assert.deepEqual(JSON.parse(accepted.storage.session), { userid: '42', token: 'fresh-token', kind: 'web', dfid: 'fresh-device' });
    assert.equal(accepted.storage.history, saved.storage.history);
  };
  accept(verify);
  assert.deepEqual(resume(start, other), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(reply('feature.invoke', verify, ok({ userid: 43 }), saved), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(reply('feature.invoke', verify, { status: 0, error_code: 20028 }, saved), { error: 'VERIFICATION_REQUIRED' });
  assert.deepEqual(clone(plugin.onResponse('feature.invoke', { error: 'TIMEOUT' }, verify.state, saved)), { error: 'TIMEOUT' });
  const changed = { ...saved, storage: { ...saved.storage, session: JSON.stringify({ userid: '43', token: 'new-owner' }) } };
  assert.deepEqual(resume(start, fresh, changed), { error: 'CANCELLED' });
  assert.deepEqual(reply('feature.invoke', verify, ok(profile), changed), { error: 'CANCELLED' });

  for (const form of [resume(start, {}), resume(start, { KuGoo: 'a_id=3116&KugooID=42' }),
    reply('feature.invoke', verify, { status: 0, error_code: 20017 }, saved),
    clone(plugin.onResponse('feature.invoke', { status: 401 }, verify.state, saved))]) {
    assert.equal(new URL(form.result.hostEffect.parameters.url).pathname, '/loginReg.php');
    assert.equal(form.result.hostEffect.parameters.allowEmptyCookies, undefined);
    assert.equal(form.storage, undefined);
    assert.deepEqual(resume(form, {}), { error: 'PERMISSION_DENIED' });
    assert.deepEqual(resume(form, other), { error: 'PERMISSION_DENIED' });
    const retry = resume(form, fresh);
    assert.deepEqual(reply('feature.invoke', retry, { status: 0, error_code: 20018 }, saved), { error: 'PERMISSION_DENIED' });
    accept(retry);
    assert.deepEqual(login('webLogin', { $continuation: { state: form.result.continuation,
      effect: { ok: false, code: 'CANCELLED' } } }, saved), { error: 'CANCELLED' });
  }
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
  const legacy = 'f'.repeat(32) + ':123:180308451';
  const base = { ...standard, album_id: 123 };
  const replacement = { ...base, recommend_album_id: 123, relate_goods: [base, hq] };
  const lookup = invoke(name, { trackId: legacy });
  assert.deepEqual(reply(name, lookup, ok([replacement])), ['standard', 'exhigh']);
  for (const change of [{ album_audio_id: 678 }, { album_id: 54 }, { recommend_album_id: 54 }, { hash: '0'.repeat(32) },
    { relate_goods: [hq] }, { relate_goods: [{ ...base, info: { ...base.info, filesize: 44 } }] }]) {
    assert.equal(reply(name, lookup, ok([{ ...replacement, ...change }])).error, 'NOT_FOUND');
  }
  const op = 'playback.resolve';
  const params = { trackId: legacy, quality: 'exhigh' };
  const guest = reply(op, invoke(op, params), ok([replacement]));
  assert.equal(JSON.parse(guest.request.body).resource.hash, hash);
  const verify = reply(op, invoke(op, params, configured), ok([replacement]), configured);
  const authorize = reply(op, verify, ok({ auth: 'grant' }), configured);
  assert.equal(new URL(authorize.request.url).searchParams.get('hash'), hash);
  const metadata = { __status: 1, base: { album_audio_id: 180308451, album_id: 123, songname: 'Song', author_name: 'Artist' },
    album_info: { album_id: 123 }, audio_info: { hash, timelength: 123000 } };
  const detail = invoke('catalog.track', { trackId: legacy });
  assert.equal(reply('catalog.track', detail, ok([metadata])).trackId, legacy);
  assert.equal(reply('catalog.track', detail, ok([{ ...metadata, album_info: { album_id: 54 } }])), null);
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
  const part = { ...item, status: 0, privilege: 10, pay_type: 3, fail_process: 12, info: { ...info, tracker_type: 'part' } };
  assert.equal(reply(name, first, ok([part])).error, 'AUTH_REQUIRED');
  assert.equal(reply(name, first, ok([{ ...part, hash: '9'.repeat(32) }])).error, 'UNAVAILABLE');
  assert.equal(reply(name, first, ok([{ ...part, album_audio_id: 11 }])).error, 'UNAVAILABLE');
  assert.equal(reply(name, first, ok([{ ...hq, status: 0, relate_goods: [part] }])).error, 'AUTH_REQUIRED');
  assert.equal(reply(name, first, ok([part, item])).quality, 'standard');
  const protectedOnly = { ...item, privilege: 8, pay_type: 0, info: { ...info, tracker_url: [], en_tracker_url: [url] } };
  assert.equal(reply(name, first, ok([protectedOnly])).error, 'AUTH_REQUIRED');
  assert.equal(reply(name, first, ok([protectedOnly, item])).quality, 'standard');
  assert.equal(reply(name, first, ok([{ ...hq, status: 0, relate_goods: [protectedOnly, item] }])).quality, 'standard');
  assert.equal(reply(name, first, ok([{ ...protectedOnly, hash: '9'.repeat(32) }])).error, 'UNAVAILABLE');
  assert.equal(reply(name, first, ok([item]), configured).error, 'CANCELLED');
  for (const changed of [{ status: 0 }, { quality: 'flac' }, { hash: '1'.repeat(32) }, { album_audio_id: 2 },
    { info: { ...info, tracker_type: 'preview' } }, { info: { ...info, tracker_url: [], en_tracker_url: [url] } },
    { info: { ...info, tracker_url: ['https://webfs.kugou.com/part/test.mp3'] } },
    { info: { ...info, tracker_url: ['https://webfs.kugou.com.example.org/test.mp3'] } }]) {
    assert.equal(reply(name, first, ok([{ ...item, ...changed }])).error, 'UNAVAILABLE');
  }
});

test('account playback verifies grants and labels the actual asset when the tracker silently downgrades', () => {
  const name = 'playback.resolve';
  const request = invoke(name, { trackId: id, quality: 'exhigh' }, configured);
  assert.equal(reply(name, request, catalog, context).error, 'CANCELLED');
  const first = reply(name, request, catalog, configured);
  assert.equal(new URL(first.request.url).pathname, '/v1/user_verify');
  for (const code of [20017, 20018, 35005]) {
    assert.equal(reply(name, first, { status: 0, error_code: code }, configured).error, 'AUTH_EXPIRED');
  }
  assert.equal(reply(name, first, { error_code: 20028 }, configured).error, 'VERIFICATION_REQUIRED');
  assert.equal(reply(name, first, ok({}), configured).error, 'UNAVAILABLE');
  for (const grant of ['', 'a b', 'a\tb', 'a\nb', '\x7f', 'a'.repeat(1025), 42, {}]) {
    assert.equal(reply(name, first, ok({ auth: grant }), configured).error, 'UNAVAILABLE');
  }
  const opaque = 'v1:grant|a+b%=&#?';
  const verify = reply(name, first, ok({ auth: opaque }), configured);
  const authorize = reply(name, verify, ok({ auth: opaque, open_time: 1790000000 }), configured);
  for (const [frame, key] of [[verify, 'authorization'], [authorize, 'auth']]) {
    const target = new URL(frame.request.url);
    assert.equal(target.hostname, 'gateway.kugou.com');
    assert.equal(target.hash, '');
    assert.deepEqual(target.searchParams.getAll(key), [opaque]);
  }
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
  const current = { ...ogg, priv_status: undefined, backupUrl: ogg.url, url: [] };
  assert.equal(reply(name, third, current, configured).result.quality, 'exhigh');
  assert.equal(reply(name, third, { ...current, extName: 'flac', hash: losslessHash, fileSize: 70000,
    backupUrl: [url.replace('.mp3', '.flac')] }, configured).result.quality, 'lossless');
  for (const change of [{ priv_status: null }, { priv_status: 0 }, { status: 0 }, { fail_process: 12 },
    { fail_process: [12] }, { fail_process: 'invalid' }, { is_free_part: 1 }, { tracker_type: 'part' },
    { album_audio_id: 123 }, { fileSize: 0 }, { fileSize: undefined }, { fileSize: 'invalid' },
    { backupUrl: [url.replace('/full/', '/part/').replace('.mp3', '.ogg')] }]) {
    assert.ok(reply(name, third, { ...current, ...change }, configured).error);
  }
  for (const change of [{ fileSize: 77 }, { hash: losslessHash }, { url: [url.replace('/full/', '/trial/')] }, { priv_status: 0 }]) {
    assert.equal(reply(name, third, { ...response, ...change }, configured).error, 'UNAVAILABLE');
  }
  const denial = { status: 1, priv_status: 0, fail_process: 12 };
  assert.deepEqual(reply(name, third, denial, configured), { error: 'UNAVAILABLE' });
  const basic = reply(name, invoke(name, { trackId: id, quality: 'standard' }, configured), catalog, configured);
  const verified = reply(name, basic, ok({ auth: 'user-grant' }), configured);
  const tracker = reply(name, verified, ok({ auth: 'track-grant', open_time: 1790000000 }), configured);
  for (const response of [denial, { status: 1, fail_process: [12] }, { status: 1, is_free_part: 1 }]) {
    assert.deepEqual(reply(name, tracker, response, configured), { error: 'UNAVAILABLE', reason: 'PLAYBACK_RESTRICTED' });
  }
  assert.equal(reply(name, third, response, context).error, 'CANCELLED');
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
  const ordered = ok({ userid: 42, listid: 7, count: 3, songs: [
    { hash, sort: 2, songname: 'Third' }, { hash: highHash, sort: 0, songname: 'First' },
    { hash: losslessHash, sort: 1, songname: 'Second' },
  ] });
  const readOrder = cursor => reply('playlist.tracks', invoke('playlist.tracks',
    { playlistId: privateId, cursor, limit: 2 }, configured), ordered, configured);
  const firstPage = readOrder('0');
  assert.deepEqual(firstPage.items.map(item => item.title), ['First', 'Second']);
  assert.equal(firstPage.nextCursor, '2');
  const secondPage = readOrder(firstPage.nextCursor);
  assert.deepEqual(secondPage.items.map(item => item.title), ['Third']);
  assert.equal(secondPage.hasMore, false);
  assert.equal(reply('playlist.tracks', owner, ok({ ...ordered.data, listid: 8 }), configured).error, 'INVALID_RESPONSE');
  assert.equal(reply('playlist.tracks', owner, ok({ ...ordered.data, userid: 43 }), configured).error, 'INVALID_RESPONSE');
  for (const cap of [100, 200]) {
    const songs = Array.from({ length: 405 }, (_, sort) => ({ sort, hash: (sort + 1).toString(16).padStart(32, '0'), songname: String(sort) }));
    const titles = [];
    let cursor;
    do {
      const query = invoke('playlist.tracks', { playlistId: privateId, cursor, limit: 43 }, configured);
      const { page, pagesize } = JSON.parse(query.request.body);
      const size = Math.min(pagesize, cap);
      const rows = songs.slice((page - 1) * size, page * size).reverse();
      const result = reply('playlist.tracks', query, ok({ listid: 7, count: songs.length, songs: rows }), configured);
      assert.ok(result.items.length > 0 && result.items.length <= 43);
      titles.push(...result.items.map(item => item.title));
      assert.ok(titles.length <= songs.length);
      cursor = result.nextCursor;
    } while (cursor);
    assert.deepEqual(titles, songs.map(song => song.songname));
  }
  const publicList = invoke('playlist.tracks', { playlistId: 'collection_3_1863870844_4_0' }, configured);
  assert.equal(new URL(publicList.request.url).searchParams.has('token'), false);

  const liked = 'library.likedTracks';
  const snapshot = reply(liked, invoke(liked, { metadataOnly: true }, configured),
    ok({ userid: 42, info: [{ type: 0, listid: 3, is_def: 2, name: '收藏歌曲', count: 5 }] }), configured);
  assert.equal(snapshot.playlistId, 'cloud:42:3:0');
  assert.equal(snapshot.trackCount, 5);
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
  const alternate = 'b'.repeat(32);
  const savedId = alternate + ':123:180308451';
  const complete = { hash: alternate, songname: 'Saved', album_audio_id: 180308451, album_id: 123,
    albuminfo: { id: 123, name: 'Release' }, cover: 'https://imge.kugou.com/example.jpg',
    singerinfo: [{ id: 456, name: 'Artist' }] };
  const verify = reply(liked, list, ok({ count: 1, info: [complete] }), configured);
  assert.deepEqual(JSON.parse(verify.request.body).data, [{ entity_id: '180308451' }]);
  const recording = { __status: 1, base: { album_audio_id: 180308451, album_id: 123, songname: 'Saved' },
    audio_info: { hash, hash_high: alternate.toUpperCase() } };
  assert.equal(reply(liked, verify, ok([recording]), configured).items[0].track.trackId, hash + ':123:180308451');
  assert.equal(reply(liked, verify, ok([recording, recording]), configured).items[0].track.trackId, savedId);
  assert.equal(reply(liked, verify, ok([{ ...recording, audio_info: { hash } }]), configured).items[0].track.trackId, savedId);
  const reissued = { ...recording, audio_info: { hash }, authors: [{ base: { author_id: 456, author_name: 'Artist' } }] };
  const refreshed = reply(liked, verify, ok([reissued]), configured).items[0].track;
  assert.equal(refreshed.trackId, hash + ':123:180308451');
  assert.equal(reply('catalog.track', invoke('catalog.track', { trackId: refreshed.trackId }), ok([reissued])).trackId, refreshed.trackId);
  for (const conflict of [
    { authors: [{ base: { author_id: 457, author_name: 'Artist' } }] },
    { base: { ...reissued.base, album_id: 999 } }, { base: { ...reissued.base, album_id: 0 } },
    { base: { ...reissued.base, album_audio_id: 999 } }, { base: { ...reissued.base, songname: 'Saved (Live)' } },
  ]) assert.equal(reply(liked, verify, ok([{ ...reissued, ...conflict }]), configured).items[0].track.trackId, savedId);
});

test('home opens daily recommendations and keeps personal songs or public fallbacks alongside playlists', () => {
  const home = 'feed.home';
  const first = invoke(home, { limit: 2 }, configured);
  assert.equal(new URL(first.request.url).searchParams.get('card_id'), '3001');
  assert.equal(new URL(invoke(home, { limit: 2 }).request.url).searchParams.get('card_id'), '3101');
  const lists = reply(home, first, ok({ song_list: [] }), configured);
  const songs = reply(home, lists, ok({ special_list: [{ global_collection_id: 'collection_1', specialname: 'Playlist' }] }), configured);
  const row = { ori_audio_name: 'Song', album_audio_id: 180308451, hash: highHash,
    audio_info: { hash }, authors: [{ author_name: 'Artist', author_id: 456 }] };
  const page = reply(home, songs, ok([row]), configured);
  assert.deepEqual(page.sections.map(section => [section.id, section.layout]),
    [['daily-entry', 'hero'], ['playlist-picks', 'playlists'], ['new-songs', 'tracks']]);
  const card = page.sections[0].cards[0];
  assert.equal(card.title, '每日推荐');
  assert.deepEqual(card.target, { kind: 'route', route: 'everyday', parameters: {} });
  assert.ok(manifest.featureRoutes.includes(card.target.route));
  assert.equal(page.sections[1].title, '推荐歌单');
  assert.equal(page.sections[1].items[0].playlist.playlistId, 'collection_1');
  assert.equal(page.sections[2].items[0].track.trackId, id);
  assert.equal(page.sections[2].items[0].track.artists[0].artistId, '456');
  const personal = reply(home, first, ok({ card_info: { card_title: '私人专属好歌' }, song_list: [row] }), configured);
  assert.deepEqual(reply(home, personal, ok({ special_list: [] }), configured).sections.map(section => section.id),
    ['daily-entry', 'concept-songs']);
  const empty = reply(home, lists, ok({ special_list: [] }), configured);
  assert.equal(reply(home, empty, ok([]), configured).error, 'UNAVAILABLE');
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

test('artist tracks use album artwork first, then the recording image or credited artist', () => {
  const op = 'artist.tracks', req = invoke(op, { artistId: '188174', limit: 3 });
  const avatar = 'http://singerimg.kugou.com/uploadpic/softhead/{size}/avatar.jpg';
  const cover = 'http://imge.kugou.com/stdmusic/{size}/cover.jpg';
  const row = { base: { audio_name: 'Song', album_audio_id: 180308451 }, audio_info: { hash }, authors: [{ base: { avatar } }] };
  const data = ok({ total: 3, songs: [row, { ...row, album_info: { cover: 'broken' }, copyright: { trans_param_departed: { union_cover: cover } } },
    { ...row, album_info: { cover }, copyright: { trans_param_departed: { union_cover: avatar } } }] });
  const urls = reply(op, req, data).items.map(track => track.artworkUrl);
  assert.deepEqual(urls, [avatar, cover, cover].map(url => url.replace('http:', 'https:').replace('{size}', '400')));
});

test('likes and playlist edits preserve release identity and require a confirmed server change', () => {
  const song = { hash, mixsongid: 180308451, fileid: 15 };
  const other = { hash, mixsongid: 180308452, fileid: 16 };
  const index = ok({ userid: 42, info: [{ listid: 6, type: 0, is_def: 2, list_create_userid: 42 }] });
  const page = rows => ok({ listid: 6, count: rows.length, info: rows });
  const batch = 'track.liked';
  const otherId = hash + ':0:180308452';
  const read = reply(batch, invoke(batch, { trackIds: [id, otherId] }, configured), index, configured);
  const fallback = reply(batch, read, ok({ listid: 6 }), configured);
  assert.equal(new URL(fallback.request.url).pathname, '/cloudlist.service/v4/get_list_all_file');
  assert.deepEqual(reply(batch, fallback, ok({ data: { listid: 6, userid: 42, count: 0 } }), configured).items,
    [{ trackId: id, liked: false }, { trackId: otherId, liked: false }]);
  assert.equal(reply(batch, fallback, ok({ data: { listid: 7, count: 0 } }), configured).error, 'INVALID_RESPONSE');
  assert.deepEqual(reply(batch, read, page([other]), configured).items,
    [{ trackId: id, liked: false }, { trackId: otherId, liked: true }]);
  const op = 'track.like';
  const add = reply(op, invoke(op, { trackId: id, liked: true }, configured), index, configured);
  const catalog = reply(op, add, ok({ ...page([]).data, list_ver: 9 }), configured);
  const adding = reply(op, catalog, ok([{ __status: 1, base: { album_audio_id: 180308451, songname: 'Song' },
    audio_info: { hash, timelength: 274500 }, authors: [{ base: { author_name: 'Singer' } }] }]), configured);
  assert.equal(new URL(adding.request.url).pathname, '/cloudlist.service/v4/add_song');
  const [entry] = JSON.parse(adding.request.body).data;
  assert.deepEqual([entry.name, entry.timelen, entry.hash], ['Singer - Song', 274, hash.toUpperCase()]);

  const alternate = 'a'.repeat(32);
  const savedId = alternate + ':123:180308451';
  const recording = { __status: 1, base: { album_audio_id: 180308451, songname: 'Song' },
    audio_info: { hash, hash_320: alternate.toUpperCase() } };
  for (const [operation, input, list] of [
    ['track.like', { trackId: savedId, liked: true }, { listid: 6, type: 0, is_def: 2 }],
    ['playlist.addTracks', { playlistId: 'cloud:42:6:0', trackIds: [savedId] }, { listid: 6, type: 0, name: 'Owned' }],
  ]) {
    const readList = reply(operation, invoke(operation, input, configured), ok({ userid: 42, info: [list] }), configured);
    const metadata = reply(operation, readList, page([]), configured);
    const saving = reply(operation, metadata, ok([recording]), configured);
    const [resource] = JSON.parse(saving.request.body).data;
    assert.deepEqual([resource.hash, resource.mixsongid, resource.album_id], [hash.toUpperCase(), 180308451, 123]);
    assert.deepEqual(reply(operation, metadata, ok([{ ...recording, album_info: { album_id: 456 } }]), configured),
      { error: 'NOT_FOUND' });
    assert.deepEqual(reply(operation, metadata, ok([{ ...recording, audio_info: { hash } }]), configured),
      { error: 'NOT_FOUND' });
  }

  const scan = reply(op, invoke(op, { trackId: id, liked: false }, configured), index, configured);
  const write = reply(op, scan, page([other, song]), configured);
  assert.deepEqual(JSON.parse(write.request.body).data, [{ fileid: 15 }]);
  function readFrame(frame, liked, path) {
    if (frame.hostEffect) {
      assert.equal(frame.hostEffect.type, 'source.continue');
      frame = invoke(op, { trackId: id, liked, $continuation: { state: frame.continuation, effect: { ok: true } } }, configured);
    }
    assert.equal(new URL(frame.request.url).pathname, path);
    assert.equal(JSON.parse(frame.request.body).page, 1);
    return frame;
  }
  const v4 = '/cloudlist.service/v4/get_list_all_file';
  const detailPath = '/v4/get_list_all_file_v3';
  for (const file of [song, other]) {
    const accepted = ok({ listid: 6, list_ver: 10, info: [{ ...file, code: 1 }] });
    const previous = ok({ ...page([]).data, list_ver: 9 });
    const verify = readFrame(reply(op, adding, accepted, configured), true, v4);
    const refresh = readFrame(reply(op, verify, previous, configured), true, '/v8/get_all_list');
    const again = readFrame(reply(op, refresh, index, configured), true, detailPath);
    assert.deepEqual(reply(op, again, previous, configured), file === song ? true : { error: 'UNAVAILABLE' });
    assert.equal(reply(op, again, ok({ ...page([]).data, list_ver: 10 }), configured).error, 'UNAVAILABLE');
  }
  for (const [liked, mutation] of [[true, adding], [false, write]]) {
    const ack = ok({ data: { list_id: 6, userid: 42, code: liked ? 1 : 0, list_ver: 10 } });
    const verify = readFrame(reply(op, mutation, ack, configured), liked, liked ? v4 : detailPath);
    assert.equal(JSON.parse(verify.request.body).listid, 6);
    const missing = liked ? [other] : [song, other];
    const target = liked ? [song, other] : [other];
    const fresh = ok({ data: { ...page(target).data, list_ver: 10 } });
    assert.equal(reply(op, verify, fresh, configured), true);
    // The first snapshot can show the previous membership, even after a successful write.
    for (const stale of [page(missing), ok({ ...page(target).data, list_ver: 9 })]) {
      const refresh = readFrame(reply(op, verify, stale, configured), liked, '/v8/get_all_list');
      const again = readFrame(reply(op, refresh, index, configured), liked, detailPath);
      assert.equal(reply(op, again, fresh, configured), true);
      assert.equal(reply(op, again, stale, configured).error, 'UNAVAILABLE');
      assert.equal(reply(op, again, { status: 0, errcode: 20018 }, configured).error, 'AUTH_EXPIRED');
      assert.equal(reply(op, refresh, ok({ userid: 42, info: [] }), configured).error, 'UNAVAILABLE');
      assert.equal(reply(op, refresh, ok({ userid: 42, info: [{ ...index.data.info[0], listid: 7 }] }), configured).error, 'INVALID_RESPONSE');
    }
    assert.equal(reply(op, mutation, ok({ data: [{ code: 4 }] }), configured).error, 'UNAVAILABLE');
    assert.equal(reply(op, mutation, ok({ data: { code: 20017 } }), configured).error, 'AUTH_EXPIRED');
    assert.equal(reply(op, mutation, ok({ data: { userid: 43, code: 0 } }), configured).error, 'AUTH_EXPIRED');
    assert.equal(reply(op, mutation, ok({ info: [{ listid: 7 }] }), configured).error, 'INVALID_RESPONSE');
    const switched = { ...configured, config: { cookie: 'userid=42; token=replaced' } };
    assert.equal(reply(op, verify, fresh, switched).error, 'AUTH_EXPIRED');
  }
  const remove = 'playlist.delete';
  const attempt = invoke(remove, { playlistId: 'cloud:42:6:0' }, configured);
  assert.equal(reply(remove, attempt, index, configured).error, 'PERMISSION_DENIED');
  assert.equal(invoke(remove, { playlistId: 'cloud:43:6:0' }, configured).error, 'PERMISSION_DENIED');
});

test('creating a playlist uses its fresh owner-local receipt and never repeats the write', () => {
  const op = 'playlist.create';
  const input = { title: 'Example', type: 'NORMAL', privacy: true };
  const existing = { name: 'Example', type: 0, listid: 17, is_pri: 1 };
  const created = { name: 'Example', type: 0, listid: 18, is_pri: 1 };
  const index = rows => ok({ userid: 42, total_ver: 5, info: rows });
  const request = reply(op, invoke(op, input, configured), index([existing]), configured);
  const data = JSON.parse(request.request.body);
  assert.equal(new URL(request.request.url).pathname, '/cloudlist.service/v5/add_list');
  assert.deepEqual([data.userid, data.total_ver, data.type, data.source, data.is_pri, data.list_create_userid, data.list_create_listid],
    [42, 0, 0, 1, 1, 0, 0]);
  for (const receipt of [{ info: created, total_ver: 6 }, { data: { list_id: '18' } }, { info: [{ listid: 18 }] }]) {
    const result = reply(op, request, ok(receipt), configured);
    assert.equal(result.playlistId, 'cloud:42:18:0');
    assert.equal(result.title, 'Example');
    assert.ok(result.editableActions.includes('addTracks'));
  }
  assert.equal(reply(op, request, ok({ info: { listid: 17 } }), configured).error, 'UNAVAILABLE');
  assert.equal(reply(op, request, ok({ info: { listid: 18, code: 2 } }), configured).error, 'UNAVAILABLE');
  assert.equal(reply(op, request, ok({ info: { listid: 18, code: 1, error_code: 12 } }), configured).error, 'UNAVAILABLE');
  assert.equal(reply(op, request, ok({ info: { listid: 18, list_create_userid: 77 } }), configured).error, 'UNAVAILABLE');
  assert.equal(reply(op, request, ok({ userid: 77, info: { listid: 18, code: 1 } }), configured).error, 'AUTH_EXPIRED');
  assert.equal(reply(op, request, ok({ listid: 17, info: { listid: 18, code: 1 } }), configured).error, 'UNAVAILABLE');

  function read(frame, rows) {
    if (frame.hostEffect) frame = invoke(op, { ...input, $continuation: { state: frame.continuation, effect: { ok: true } } }, configured);
    assert.equal(new URL(frame.request.url).pathname, '/v8/get_all_list');
    return reply(op, frame, index(rows), configured);
  }
  const confirmed = reply(op, request, ok({ info: { ...created, list_create_userid: 42, source: 1, code: 1 } }), configured);
  assert.equal(confirmed.hostEffect.type, 'source.continue');
  assert.equal(read(confirmed, [existing, created]).playlistId, 'cloud:42:18:0');
  assert.equal(read(confirmed, [existing]).playlistId, 'cloud:42:18:0');
  assert.equal(read(confirmed, [{ ...created, list_create_userid: 77 }]).error, 'UNAVAILABLE');
  let frame = reply(op, request, ok({ total_ver: 6 }), configured);
  frame = read(frame, [existing]);
  frame = read(frame, [created, existing]);
  assert.equal(read(frame, [created, existing]).playlistId, 'cloud:42:18:0');
});

test('editable public and private playlists keep the requested identity and expose only verified own actions', () => {
  const op = 'playlist.get';
  const publicId = 'collection_3_42_18_0';
  const owned = { name: 'Mine', listid: 18, type: 0, global_collection_id: publicId, list_create_userid: 42, is_publish: 1 };
  for (const playlistId of [publicId, 'cloud:42:18:0']) {
    const request = invoke(op, { playlistId }, configured);
    const result = reply(op, request, ok({ userid: 42, info: [owned] }), configured);
    assert.equal(result.playlistId, playlistId);
    assert.ok(result.editableActions.includes('delete'));
  }
  const guest = invoke(op, { playlistId: publicId });
  const detail = reply(op, guest, ok({ list_info: owned }));
  assert.equal(detail.playlistId, publicId);
  assert.equal(detail.editableActions, undefined);
  const empty = reply('playlist.tracks', invoke('playlist.tracks', { playlistId: 'cloud:42:18:0' }, configured),
    ok({ listid: 18, count: 0 }), configured);
  assert.deepEqual(empty, { items: [], hasMore: false, nextCursor: null });
});

test('edits add the exact recording to an empty owned list and confirm add, remove and delete independently', () => {
  const owner = { listid: 18, type: 0, is_pri: 1, name: 'Mine', count: 0 };
  const index = rows => ok({ userid: 42, total_ver: 9, info: rows });
  const input = { playlistId: 'cloud:42:18:0', trackIds: [id] };
  const track = { hash, add_mixsongid: 180308451, file_id: 38 };
  const tracks = ok({ userid: 42, listid: 18, count: 1, songs: [track] });
  const add = 'playlist.addTracks';
  let frame = reply(add, invoke(add, input, configured), index([owner]), configured);
  assert.equal(reply(add, frame, ok({ listid: 27, count: 0 }), configured).error, 'INVALID_RESPONSE');
  const alternate = reply(add, frame, ok({ count: 1 }), configured);
  assert.equal(new URL(alternate.request.url).pathname, '/cloudlist.service/v4/get_list_all_file');
  assert.equal(reply(add, alternate, ok({ count: 1 }), configured).error, 'INVALID_RESPONSE');
  frame = reply(add, frame, ok({ listid: 18, list_ver: 9 }), configured);
  frame = reply(add, frame, ok([{ __status: 1, base: { album_audio_id: 180308451, songname: '李白', author_name: '李荣浩' },
    audio_info: { hash, timelength: 273000 } }]), configured);
  assert.equal(new URL(frame.request.url).pathname, '/cloudlist.service/v4/add_song');
  const resource = JSON.parse(frame.request.body).data[0];
  assert.deepEqual([resource.mixsongid, resource.timelen], [180308451, 273]);
  const acknowledgement = { fileid: 38, code: 1, hash: resource.hash, mixsongid: resource.mixsongid };
  const before = ok({ listid: 18, list_ver: 9, count: 0 });
  for (const change of [{ code: 2 }, { error_code: 12 }, { listid: 27 }]) {
    const rejected = ok({ listid: 18, info: [acknowledgement, { fileid: 39, ...change }] });
    assert.equal(reply(add, frame, rejected, configured).error, 'UNAVAILABLE');
  }
  assert.equal(reply(add, frame, ok({ info: [{ ...acknowledgement, userid: 43 }] }), configured).error, 'AUTH_EXPIRED');
  for (const change of [{}, { hash: highHash }, { fileid: 0 }, { mixsongid: 456 }]) {
    const receipt = ok({ list_ver: 10, info: [{ ...acknowledgement, ...change }] });
    const pending = reply(add, frame, receipt, configured);
    assert.equal(pending.hostEffect.type, 'source.continue');
    const check = invoke(add, { ...input, $continuation: { effect: { ok: true }, state: pending.continuation } }, configured);
    const again = reply(add, check, before, configured);
    const outcome = reply(add, again, before, configured);
    if (!Object.keys(change).length) assert.equal(outcome, true);
    else assert.equal(outcome.error, 'UNAVAILABLE');
    assert.equal(reply(add, again, ok({ listid: 18, list_ver: 10, count: 0 }), configured).error, 'UNAVAILABLE');
  }
  frame = reply(add, frame, ok({ listid: 18, list_ver: 10, data: [{ fileid: 38 }] }), configured);
  assert.equal(frame.hostEffect.type, 'source.continue');
  frame = invoke(add, { ...input, $continuation: { effect: { ok: true }, state: frame.continuation } }, configured);
  const verifyPath = '/cloudlist.service/v4/get_list_all_file';
  assert.equal(new URL(frame.request.url).pathname, verifyPath);
  assert.equal(JSON.parse(frame.request.body).listid, 18);
  assert.equal(reply(add, frame, tracks, configured), true);
  const fresh = ok({ ...tracks.data, list_ver: 11 });
  const stale = ok({ ...tracks.data, list_ver: 9 });
  for (const lagging of [stale, ok({ listid: 18, count: 0 }), ok({ listid: 18 })]) {
    const recheck = reply(add, frame, lagging, configured);
    assert.equal(new URL(recheck.request.url).pathname, '/v4/get_list_all_file_v3');
    assert.equal(JSON.parse(recheck.request.body).listid, 18);
    assert.equal(reply(add, recheck, fresh, configured), true);
    assert.equal(reply(add, recheck, stale, configured).error, 'UNAVAILABLE');
    assert.equal(reply(add, recheck, ok({ listid: 18, count: 0 }), configured).error, 'UNAVAILABLE');
  }
  assert.equal(reply(add, frame, ok({ ...tracks.data, listid: 27 }), configured).error, 'INVALID_RESPONSE');
  assert.equal(reply(add, frame, { error_code: 20018 }, configured).error, 'AUTH_EXPIRED');
  assert.equal(reply(add, frame, { errcode: 20028 }, configured).error, 'VERIFICATION_REQUIRED');

  const remove = 'playlist.removeTracks';
  frame = reply(remove, invoke(remove, input, configured), index([{ ...owner, count: 1 }]), configured);
  frame = reply(remove, frame, tracks, configured);
  assert.deepEqual(JSON.parse(frame.request.body).data, [{ fileid: 38 }]);
  frame = reply(remove, frame, ok({ info: { listid: 18, code: 0 } }), configured);
  assert.equal(reply(remove, frame, ok({ count: 0 }), configured), true);
  function recheck(operation, pending, path) {
    assert.equal(pending.hostEffect.type, 'source.continue');
    assert.ok(pending.retryAfterMs > 0 && pending.retryAfterMs <= 1000);
    const result = invoke(operation, { ...input, $continuation: { effect: { ok: true }, state: pending.continuation } }, configured);
    assert.equal(new URL(result.request.url).pathname, path);
    return result;
  }
  const verifyRemoval = recheck(remove, reply(remove, frame, tracks, configured), '/v4/get_list_all_file_v3');
  assert.equal(reply(remove, verifyRemoval, tracks, configured).error, 'UNAVAILABLE');
  assert.equal(reply(remove, verifyRemoval, ok({ count: 0 }), configured), true);

  const del = 'playlist.delete';
  frame = reply(del, invoke(del, { playlistId: input.playlistId }, configured), index([owner]), configured);
  assert.equal(new URL(frame.request.url).pathname, '/cloudlist.service/v3/delete_list');
  assert.equal(JSON.parse(frame.request.body).type, 0);
  frame = reply(del, frame, ok({ total_ver: 11, info: { listid: 18, code: 0 } }), configured);
  assert.equal(reply(del, frame, index([]), configured), true);
  const verifyDelete = recheck(del, reply(del, frame, index([owner]), configured), '/v8/get_all_list');
  assert.equal(reply(del, verifyDelete, index([owner]), configured).error, 'UNAVAILABLE');
  assert.equal(reply(del, verifyDelete, index([]), configured), true);
});

test('collection membership keeps albums, subscriptions and owned playlists distinct', () => {
  const op = 'collection.saved';
  const cloud = ok({ userid: 42, total_ver: 5, info: [
    { source: 2, type: 1, name: 'Album', listid: 17, list_create_listid: 23 },
    { source: 1, type: 0, name: 'Own', listid: 19, global_collection_id: 'own' },
  ] });
  const check = (type, id) => reply(op, invoke(op, { type, id }, configured), cloud, configured);
  assert.equal(check('album', '23'), true);
  assert.equal(check('playlist', 'own'), false);
  const save = 'collection.save';
  assert.equal(reply(save, invoke(save, { type: 'playlist', id: 'own', saved: false }, configured), cloud, configured), true);
  for (const action of ['track.like', 'playlist.create', 'playlist.addTracks', 'collection.save']) {
    assert.equal(invoke(action).error, 'AUTH_REQUIRED');
  }
});

test('public links round-trip without exposing private playlist identifiers', () => {
  const share = (kind, id) => invoke('feature.invoke', { feature: 'social', action: 'shareLink', parameters: { resource: { kind, id } } }).result;
  for (const [kind, type, key] of [['Song', 'track', id], ['Album', 'album', '968143'], ['Playlist', 'playlist', 'collection_3_1863870844_4_0']]) {
    const url = share(kind, key);
    assert.deepEqual(invoke('links.resolve', { url }).contentRef, { providerId: 'kugou', type, contentId: key });
  }
  assert.equal(share('Playlist', 'cloud:42:3:0'), null);
  assert.equal(invoke('links.resolve', { url: 'https://www.kugou.com.example.org/yy/album/single/968143.html' }), null);
});

test('official QR login verifies the approved identity and restricts reauthorization to the current account', async () => {
  const { beginQrLogin, onQrLoginResponse } = await import('./src/qr-login.js');
  const { kugouAccount } = await import('./src/auth.js');
  const initial = { ...configured, secureRandomBase64: 'a'.repeat(128) };
  const action = (name, ctx, ticket) => beginQrLogin({ feature: 'login', action: name, parameters: { ticket } }, ctx);
  const receive = (state, data, ctx, status = 200) => onQrLoginResponse({ status, body: JSON.stringify(data) }, state, ctx);
  const issued = action('startQrLogin', initial);
  const key = '11111111-aaaa-bbbb-cccc-1234567890ab';
  const first = receive(issued.state, ok({ qrcode: key, url: 'https://example.invalid/' }), initial);
  const { ticket, url } = first.result;
  assert.equal(url, 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=3116&qrcode=' + key);
  assert.notEqual(ticket, key);
  const stored = JSON.parse(first.storage.qrLoginAttempt);
  assert.deepEqual(Object.keys(stored).sort(), ['digest', 'owner']);
  assert.match(stored.digest, /^[a-f0-9]{64}$/);
  assert.equal(first.storage.qrLoginAttempt.includes(key), false);
  assert.equal(first.storage.qrLoginAttempt.includes(ticket), false);
  assert.equal(receive(issued.state, ok({ qrcode: 'https://example.invalid' }), initial).error, 'INVALID_RESPONSE');
  const ctx = { ...initial, storage: first.storage };
  assert.equal(kugouAccount(ctx).userid, '42');
  assert.equal(action('pollQrLogin', ctx, key).error, 'CANCELLED');
  assert.equal(action('pollQrLogin', ctx, ticket.replace(key, '99999999-aaaa-bbbb-cccc-1234567890ab')).error, 'CANCELLED');
  const poll = action('pollQrLogin', ctx, ticket);
  assert.equal(JSON.stringify(poll.state).includes(key), false);
  const endpoint = new URL(poll.request.url);
  assert.equal(endpoint.origin + endpoint.pathname, 'https://login-user.kugou.com/v2/get_userinfo_qrcode');
  assert.equal(endpoint.searchParams.get('qrcode'), key);
  assert.equal(endpoint.searchParams.has('token'), false);
  const credentials = { userid: 42, token: 'synthetic-approved-session' };
  for (const [wire, state] of [[1, 'pending'], [2, 'scanned']]) {
    assert.deepEqual(receive(poll.state, ok({ status: wire, ...credentials }), ctx), { result: { state, authenticated: false } });
  }
  assert.equal(receive(poll.state, ok({ status: 3 }), ctx).error, 'UNAVAILABLE');
  assert.equal(receive(poll.state, ok({ status: [4], ...credentials }), ctx).error, 'UNAVAILABLE');
  assert.equal(receive(poll.state, ok({ status: 4 }), ctx).error, 'INVALID_RESPONSE');
  assert.equal(receive(poll.state, ok({ status: 4, ...credentials }), ctx, 403).error, 'PERMISSION_DENIED');
  assert.equal(receive(poll.state, { status: 0, error_code: 20028 }, ctx).error, 'VERIFICATION_REQUIRED');
  assert.deepEqual(receive(poll.state, ok({ status: 4, ...credentials, userid: 77 }), ctx), { error: 'PERMISSION_DENIED' });

  const check = receive(poll.state, ok({ status: 4, ...credentials }), ctx);
  assert.equal(new URL(check.request.url).pathname, '/v3/get_my_info');
  assert.equal(check.storage, undefined);
  assert.deepEqual(receive(check.state, ok({ userid: 77 }), ctx), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(receive(check.state, { status: 0, error_code: 20017 }, ctx), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(receive(check.state, {}, ctx, 401), { error: 'PERMISSION_DENIED' });
  const accepted = receive(check.state, ok(profile), ctx);
  assert.deepEqual(accepted.result, { state: 'authenticated', authenticated: true });
  const approved = { ...ctx, storage: accepted.storage };
  assert.equal(kugouAccount(approved).token, credentials.token);
  assert.equal(kugouAccount(approved).kind, 'qr');
  assert.equal(reply('feature.invoke', login('sessionState', {}, approved), ok(profile), approved).result.kind, 'qr');
  const web = login('webLogin', {}, approved).result;
  assert.equal(new URL(web.hostEffect.parameters.url).pathname, '/loginReg.php');
  assert.equal(web.hostEffect.parameters.allowEmptyCookies, undefined);
  assert.deepEqual(login('webLogin', { $continuation: { state: web.continuation,
    effect: { ok: true, result: { cookies: { KuGoo: 'a_id=3116&KugooID=77&t=old-cookie' } } } } }, approved),
    { error: 'PERMISSION_DENIED' });
  assert.equal(accepted.storage.qrLoginAttempt, undefined);

  const approveAs = (owner, userid) => {
    const start = action('startQrLogin', owner);
    const issued = receive(start.state, ok({ qrcode: key }), owner);
    const current = { ...owner, storage: issued.storage };
    const waiting = action('pollQrLogin', current, issued.result.ticket);
    return { current, checked: receive(waiting.state, ok({ status: 4, ...credentials, userid }), current) };
  };
  const persisted = approveAs(approved, 77);
  assert.deepEqual(persisted.checked, { error: 'PERMISSION_DENIED' });
  assert.equal(kugouAccount(persisted.current).userid, '42');
  const guest = approveAs({ ...context, secureRandomBase64: initial.secureRandomBase64 }, 77);
  assert.equal(guest.checked.storage, undefined);
  assert.deepEqual(receive(guest.checked.state, ok(profile), guest.current), { error: 'AUTH_EXPIRED' });
  const firstLogin = receive(guest.checked.state, ok({ userid: 77 }), guest.current);
  assert.deepEqual(firstLogin.result, { state: 'authenticated', authenticated: true });
  assert.equal(kugouAccount({ ...guest.current, storage: firstLogin.storage }).userid, '77');

  const expired = receive(poll.state, ok({ status: 0 }), ctx);
  assert.equal(expired.result.state, 'expired');
  assert.equal(kugouAccount({ ...ctx, storage: expired.storage }).userid, '42');
  const replaced = action('startQrLogin', { ...ctx, secureRandomBase64: 'b'.repeat(128) });
  const next = receive(replaced.state, ok({ qrcode: '22222222-aaaa-bbbb-cccc-1234567890ab' }), ctx);
  const newer = { ...ctx, storage: next.storage };
  assert.equal(action('cancelQrLogin', newer, ticket).storage, undefined);
  assert.equal(receive(check.state, ok(profile), newer).error, 'CANCELLED');
  assert.equal(action('pollQrLogin', { ...ctx, config: {} }, ticket).error, 'CANCELLED');
  const cancelled = action('cancelQrLogin', newer, next.result.ticket);
  assert.equal(cancelled.storage.qrLoginAttempt, undefined);
  assert.equal(kugouAccount({ ...newer, storage: cancelled.storage }).userid, '42');
});
