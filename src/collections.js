// SPDX-License-Identifier: GPL-3.0-only
import { cbc } from '@noble/ciphers/aes.js';
import { bytesToHex } from '@noble/ciphers/utils.js';
import { kugouAccount, modulus, profileProof } from './auth.js';
import { md5Hex, midFor, signedRequest } from './kugou-api.js';
import { artwork, catalogText, positiveId } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const cloudRouter = 'cloudlist.service.kugou.com';
const pageSize = 100;
const base64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function fromBase64(value) {
  if (typeof value !== 'string' || value.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('Invalid base64');
  const end = value.replace(/=+$/, '').length;
  const bytes = new Uint8Array(Math.floor(end * 6 / 8));
  let bits = 0, count = 0, index = 0;
  for (let i = 0; i < end; i++) {
    bits = bits << 6 | base64Chars.indexOf(value[i]);
    count += 6;
    if (count >= 8) { count -= 8; bytes[index++] = bits >>> count & 255; }
  }
  return bytes;
}

function toBase64(bytes) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const word = bytes[i] << 16 | (bytes[i + 1] || 0) << 8 | (bytes[i + 2] || 0);
    value += base64Chars[word >>> 18] + base64Chars[word >>> 12 & 63] +
      (i + 1 < bytes.length ? base64Chars[word >>> 6 & 63] : '=') + (i + 2 < bytes.length ? base64Chars[word & 63] : '=');
  }
  return value;
}

function utf8(text) {
  const binary = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function parseBytes(bytes) {
  return JSON.parse(decodeURIComponent(Array.from(bytes, n => '%' + n.toString(16).padStart(2, '0')).join('')));
}

// KuGou sends a temporary AES seed through RSAES-PKCS1-v1_5 with the Concept public key.
function envelope(context, length, makeProof) {
  const random = fromBase64(context.secureRandomBase64);
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  let key = '', i = 0;
  while (key.length < length && i < random.length) {
    const n = random[i++];
    if (n < 252) key += alphabet[n % alphabet.length];
  }
  const message = utf8(JSON.stringify(makeProof(key)));
  if (key.length !== length || message.length > 117) throw new Error('Invalid envelope');
  const encoded = new Uint8Array(128);
  encoded[1] = 2;
  const delimiter = 127 - message.length;
  for (let j = 2; j < delimiter;) {
    if (i >= random.length) throw new Error('Missing entropy');
    const n = random[i++];
    if (n) encoded[j++] = n;
  }
  encoded.set(message, delimiter + 1);
  const block = BigInt('0x' + bytesToHex(encoded));
  let power = block;
  for (let j = 0; j < 16; j++) power = power * power % modulus;
  const p = (power * block % modulus).toString(16).padStart(256, '0');
  return { key, p };
}

function cloudCipher(key) {
  const digest = md5Hex(key);
  return cbc(utf8(digest.slice(0, 16)), utf8(digest.slice(16)));
}

export function encryptedCloudRequest(context, session, path, body) {
  if (!session) return { error: 'AUTH_REQUIRED' };
  try {
    const clienttime = Math.floor(Date.now() / 1000);
    const { key, p } = envelope(context, 6, aes => ({ aes, uid: session.userid, token: session.token }));
    const params = { appid: 3116, clientver: 11440, clienttime,
      key: md5Hex('3116LnT6xpN3khm36zse0QzvmgTZ3waWdRSA11440' + clienttime), p: p.toUpperCase() };
    const encrypted = toBase64(cloudCipher(key).encrypt(utf8(JSON.stringify(body))));
    // delete_list carries Base64 text with an Android signature. The modify endpoints send the AES bytes.
    if (path === '/v2/delete_list') {
      const request = signedRequest(context, gateway + path, { ...params, last_area: 'gztx', last_time: clienttime }, {
        session, router: cloudRouter, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: encrypted,
      });
      return { request: { ...request, responseEncoding: 'base64' }, key };
    }
    const mid = midFor(context, session);
    const dfid = session.dfid || '-';
    const query = Object.entries({ ...params, mid, dfid }).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
    return { key, request: {
      url: gateway + path + '?' + query, method: 'POST', body: encrypted, bodyEncoding: 'base64', responseEncoding: 'base64',
      headers: { 'x-router': cloudRouter, mid, dfid, clienttime: String(clienttime), 'Content-Type': 'application/json;charset=utf-8',
        'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': '1', 'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F' },
    } };
  } catch { return invalid(); }
}

function transportError(response) {
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 401) return { error: 'AUTH_EXPIRED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  return response.status >= 200 && response.status < 300 ? null : { error: 'NETWORK' };
}

function checked(body) {
  if (!body || body.status == null) return invalid();
  if (Number(body.status) === 1 && Number(body.error_code || 0) === 0) return body;
  const code = Number(body.error_code);
  if ([20017, 20018, 35005].includes(code)) return { error: 'AUTH_EXPIRED' };
  if (code === 20028) return { error: 'VERIFICATION_REQUIRED' };
  return { error: 'UNAVAILABLE' };
}

export function encryptedCloudResponse(response, key) {
  const failure = transportError(response);
  if (failure) return failure;
  try {
    const bytes = fromBase64(response.bodyBase64);
    try { return checked(parseBytes(cloudCipher(key).decrypt(bytes))); }
    catch { return checked(parseBytes(bytes)); } // The gateway can send a plaintext JSON rejection.
  } catch { return invalid(); }
}

function artistWrite(context, session, state) {
  try {
    const clienttime = Math.floor(Date.now() / 1000);
    const { key, p } = envelope(context, 16, key => ({ clienttime, key }));
    const material = md5Hex(key);
    const singerid = Number(state.id);
    const encrypted = cbc(utf8(material), utf8(material.slice(16))).encrypt(utf8(JSON.stringify({ singerid, token: session.token })));
    const path = state.saved ? '/followservice/v3/follow_singer' : '/followservice/v3/unfollow_singer';
    return {
      request: signedRequest(context, gateway + path, { clienttime }, { session,
        body: { plat: 0, userid: Number(session.userid), singerid, source: 7, p, params: bytesToHex(encrypted) } }),
      state: { ...state, stage: 'written' },
    };
  } catch { return invalid(); }
}

function followed(context, session, state) {
  const clienttime = Math.floor(Date.now() / 1000);
  const p = profileProof(session, clienttime);
  if (!p) return { error: 'AUTH_EXPIRED' };
  return { request: signedRequest(context, gateway + '/v4/follow_list', { plat: 1, clienttime }, {
    session, router: 'relationuser.kugou.com', body: {
      merge: 2, need_iden_type: 1, ext_params: 'k_pic,jumptype,singerid,score',
      userid: Number(session.userid), type: 0, id_type: 0, p,
    },
  }), state: { ...state, stage: 'followed' } };
}

function artist(row) {
  if (!row || (row.iden_type != null && Number(row.iden_type) !== 1)) return null;
  let ext = row.ext_params;
  if (typeof ext === 'string') {
    try { ext = JSON.parse(ext); } catch { ext = null; }
  }
  const artistId = positiveId(row.singerid) || positiveId(ext?.singerid) || positiveId(row.author_id);
  return artistId ? { artistId, name: catalogText(row.singername || row.nickname || row.author_name),
    artworkUrl: artwork(row.pic || ext?.k_pic) } : null;
}

function followedResponse(context, session, state, data) {
  const rows = Array.isArray(data) ? data : data?.lists;
  if (!Array.isArray(rows)) return invalid();
  const artists = new Map();
  for (const row of rows) {
    const value = artist(row);
    if (value && !artists.has(value.artistId)) artists.set(value.artistId, value);
  }
  if (state.operation === 'library.followedArtists') {
    const all = [...artists.values()].filter(value => value.name);
    const items = all.slice(state.offset, state.offset + state.limit).map(artist => ({ type: 'artist', artist }));
    const next = state.offset + items.length;
    return { items, hasMore: next < all.length, nextCursor: next < all.length ? String(next) : null };
  }
  const saved = artists.has(state.id);
  if (state.operation === 'collection.saved') return saved;
  return state.saved === saved ? true : artistWrite(context, session, state);
}

function cloudIndex(context, session, state) {
  const page = Math.floor(state.offset / pageSize) + 1;
  return {
    request: signedRequest(context, gateway + '/v8/get_all_list', { plat: 1 }, {
      session, router: cloudRouter, body: {
        userid: Number(session.userid), token: session.token, total_ver: 0, type: 2, page, pagesize: pageSize,
      },
    }), state: { ...state, stage: 'cloud' },
  };
}

function detail(context, state) {
  const request = state.type === 'album'
    ? signedRequest(context, gateway + '/kmr/v2/albums', {}, {
      router: 'openapi.kugou.com', headers: { 'kg-tid': '255' },
      body: { data: [{ album_id: Number(state.id) }], is_buy: 0, fields: 'album_id,album_name,authors' },
    })
    : signedRequest(context, gateway + '/pubsongs/v2/get_other_list_file_nofilt', {
      area_code: 1, begin_idx: 0, plat: 1, type: 1, mode: 1, personal_switch: 1, pagesize: 1, global_collection_id: state.id,
    });
  return { request, state: { ...state, stage: 'detail' } };
}

function add(context, session, state, data) {
  let name, owner, listId;
  if (state.type === 'album') {
    if (!Array.isArray(data)) return invalid();
    const album = data.find(row => positiveId(row?.album_id) === state.id);
    if (!album) return { error: 'NOT_FOUND' };
    name = catalogText(album.album_name);
    owner = positiveId(album.authors?.[0]?.author_id);
    listId = state.id;
  } else {
    const list = data?.list_info;
    if (!list || list.global_collection_id !== state.id) return { error: 'NOT_FOUND' };
    name = catalogText(list.name);
    owner = positiveId(list.list_create_userid);
    listId = positiveId(list.list_create_listid);
    if (owner === session.userid || Number(list.is_pri) === 1) return { error: 'PERMISSION_DENIED' };
  }
  if (!name || !listId || (state.type === 'playlist' && !owner)) return invalid();
  return { request: signedRequest(context, gateway + '/cloudlist.service/v5/add_list', {}, { session, body: {
    userid: Number(session.userid), token: session.token, total_ver: state.version ?? 0,
    name, type: 1, source: state.type === 'album' ? 2 : 1, is_pri: 0, list_create_userid: owner,
    list_create_listid: listId, list_create_gid: state.type === 'album' ? '' : state.id, from_shupinmv: 0,
  } }), state: { ...state, stage: 'written' } };
}

function savedAlbum(row) {
  if (Number(row?.source) !== 2 || Number(row.type) !== 1) return null;
  const albumId = positiveId(row.list_create_listid);
  const title = catalogText(row.name);
  return albumId && title ? { type: 'album', album: { albumId, title, artworkUrl: artwork(row.pic) } } : null;
}

const privateId = /^cloud:([1-9]\d*):(\d+):([01])$/;

function matches(row, state) {
  if (!row) return false;
  if (state.type === 'album') return Number(row.source) === 2 && positiveId(row.list_create_listid) === state.id;
  if (Number(row.source) === 2) return false;
  const local = privateId.exec(state.id);
  if (local) return String(row.listid) === local[2] && String(row.type) === local[3];
  return row.list_create_gid === state.id || row.global_collection_id === state.id;
}

function cloudResponse(context, session, state, data) {
  if (data?.userid != null && String(data.userid) !== session.userid) return { error: 'AUTH_EXPIRED' };
  const rows = data?.info;
  if (!Array.isArray(rows) || rows.length > pageSize) return invalid();
  const version = Number.isSafeInteger(data.total_ver) && data.total_ver >= 0 ? data.total_ver : 0;
  const items = [];
  const start = state.offset - state.offset % pageSize;
  let i = state.offset % pageSize;
  for (; i < rows.length; i++) {
    const row = rows[i];
    if (state.operation === 'library.savedAlbums') {
      const album = savedAlbum(row);
      if (album) items.push(album);
      if (items.length === state.limit) { i++; break; }
    } else if (matches(row, state)) {
      if (row.type == null || ![0, 1].includes(Number(row.type))) return invalid();
      const saved = Number(row.type) === 1;
      if (state.operation === 'collection.saved') return saved;
      // Only a subscription row can be removed; passing an owned list ID deletes the playlist itself.
      if (!saved) return state.saved ? { error: 'PERMISSION_DENIED' } : true;
      if (state.saved) return true;
      const listid = positiveId(row.listid);
      if (!listid || !Number.isSafeInteger(Number(listid))) return invalid();
      const result = encryptedCloudRequest(context, session, '/v2/delete_list', { listid: Number(listid), total_ver: version, type: 1 });
      if (result.error) return result;
      return { request: result.request, state: { ...state, stage: 'removed', key: result.key } };
    }
  }
  const offset = start + i;
  const more = i < rows.length || rows.length === pageSize;
  if (items.length) return { items, hasMore: more, nextCursor: more ? String(offset) : null };
  if (more) {
    // Reserve two calls for loading metadata and subscribing on a late page.
    const budget = state.operation === 'collection.save' && state.saved ? 2 : state.operation === 'collection.save' ? 3 : 4;
    if (state.hops >= budget) return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: { offset, account: state.account } };
    return cloudIndex(context, session, { ...state, offset, hops: state.hops + 1 });
  }
  if (state.operation === 'library.savedAlbums') return { items, hasMore: false };
  if (state.operation === 'collection.saved') return false;
  if (!state.saved) return true;
  if (privateId.test(state.id)) return { error: 'NOT_FOUND' };
  return detail(context, { ...state, version });
}

function accountKey(session) {
  return md5Hex(JSON.stringify([session.userid, session.token]));
}

function start(operation, params, context) {
  const session = kugouAccount(context);
  if (!session) return { error: 'AUTH_REQUIRED' };
  const account = accountKey(session);
  const resume = params.$continuation;
  if (resume && (!resume.effect?.ok || resume.state?.account !== account)) return { error: 'AUTH_EXPIRED' };
  const offset = Number(resume?.state?.offset ?? params.cursor ?? params.offset ?? 0);
  const limit = Number(params.limit ?? 30);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) return invalid();
  const state = { operation, account, offset, limit: Math.min(100, limit), hops: 1 };
  if (operation === 'library.followedArtists') return followed(context, session, state);
  if (operation === 'library.savedAlbums') return cloudIndex(context, session, state);
  const { type, id, saved } = params;
  if (!['album', 'artist', 'playlist'].includes(type)) return { error: 'UNSUPPORTED' };
  if (typeof id !== 'string') return invalid();
  if (operation === 'collection.save' && typeof saved !== 'boolean') return invalid();
  if (type === 'playlist') {
    const local = privateId.exec(id);
    if (local && local[1] !== session.userid) return { error: 'PERMISSION_DENIED' };
    if (!local && !/^[A-Za-z0-9_-]{1,256}$/.test(id)) return { error: 'NOT_FOUND' };
  } else if (!positiveId(id) || !Number.isSafeInteger(Number(id))) return { error: 'NOT_FOUND' };
  const selected = { ...state, type, id, saved };
  return type === 'artist' ? followed(context, session, selected) : cloudIndex(context, session, selected);
}

export const collectionOperations = Object.fromEntries([
  'library.followedArtists', 'library.savedAlbums', 'collection.saved', 'collection.save',
].map(operation => [operation, (params, context) => start(operation, params, context)]));

export function onCollectionResponse(operation, response, state, context) {
  if (state?.operation !== operation) return invalid();
  const session = kugouAccount(context);
  if (!session || accountKey(session) !== state.account) return { error: 'AUTH_EXPIRED' };
  if (state.stage === 'removed') {
    const result = encryptedCloudResponse(response, state.key);
    return result.error ? result : true;
  }
  const fail = transportError(response);
  if (fail) return fail;
  let body;
  try { body = checked(JSON.parse(response.body)); } catch { return invalid(); }
  if (body.error) return body;
  switch (state.stage) {
    case 'followed': return followedResponse(context, session, state, body.data);
    case 'cloud': return cloudResponse(context, session, state, body.data);
    case 'detail': return add(context, session, state, body.data);
    case 'written': return true;
    default: return invalid();
  }
}
