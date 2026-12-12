// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount, sessionTag } from './auth.js';
import { cloudTrackResource, signedRequest, trackRequest } from './kugou-api.js';
import { cloudTrackPage } from './library.js';
import { confirmsCloudAddition, decodeTrackId, positiveId } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const router = 'cloudlist.service.kugou.com';
const size = 100;
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function wireId(id) {
  return Number.isSafeInteger(Number(id)) ? Number(id) : id;
}

function start(operation, params, context) {
  const session = kugouAccount(context);
  if (!session) return { error: 'AUTH_REQUIRED' };
  const resumed = params.$continuation;
  if (resumed) {
    if (!resumed.effect?.ok || resumed.state?.operation !== operation) return invalid();
    return dispatch(context, resumed.state);
  }
  const batch = operation === 'track.liked' && params.trackIds !== undefined;
  if (batch && (!Array.isArray(params.trackIds) || !params.trackIds.length || params.trackIds.length > 100)) return invalid();
  if (operation === 'track.like' && typeof params.liked !== 'boolean') return invalid();
  const ids = batch ? [...new Set(params.trackIds)] : [params.trackId];
  if (!ids.every(id => decodeTrackId(id))) return { error: 'NOT_FOUND' };
  return dispatch(context, { operation, ids, batch, userid: session.userid, tag: sessionTag(context), wanted: params.liked,
    stage: 'index', page: 1, read: 0, found: [], fileids: [], hops: 0 });
}

export const likeOperations = Object.fromEntries(['track.liked', 'track.like'].map(operation =>
  [operation, (params, context) => start(operation, params, context)]));

function dispatch(context, state) {
  const session = kugouAccount(context);
  if (!session || session.userid !== state.userid || sessionTag(context) !== state.tag) return { error: 'AUTH_EXPIRED' };
  if (state.hops >= 4) {
    return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: { ...state, hops: 0 },
      retryAfterMs: state.verify && state.page === 1 ? state.rechecked ? 700 : 350 : undefined };
  }
  state = { ...state, hops: state.hops + 1 };
  const auth = { userid: wireId(session.userid), token: session.token };
  function cloud(path, body, params = { plat: 1 }) {
    const route = path.startsWith('/cloudlist.service/') ? undefined : router;
    return { request: signedRequest(context, gateway + path, params, { session, router: route, body: { ...auth, ...body } }), state };
  }
  const listid = wireId(state.listid || '0');
  switch (state.stage) {
    case 'index':
      return cloud('/v8/get_all_list', { type: 2, total_ver: 0, page: state.page, pagesize: size });
    case 'songs':
      return cloud(state.liteFiles ? '/cloudlist.service/v4/get_list_all_file' : '/v4/get_list_all_file_v3', { type: 0, listid, page: state.page, pagesize: size,
        area_code: 1, allplatform: 1, show_cover: 0, show_relate_goods: 0 });
    case 'metadata':
      return { request: trackRequest(context, decodeTrackId(state.ids[0])), state };
    case 'write':
      if (state.wanted) {
        return cloud('/cloudlist.service/v4/add_song', { listid, list_ver: 0, type: 0, slow_upload: 1,
          scene: 'false;null', data: [state.entry] }, { last_time: Math.floor(Date.now() / 1000), last_area: 'gztx' });
      }
      return cloud('/v4/delete_songs', { listid, list_ver: 0, type: 0, data: state.fileids.map(fileid => ({ fileid: wireId(fileid) })) }, {});
    default:
      return invalid();
  }
}

function statusResult(state) {
  const items = state.ids.map(trackId => ({ trackId, liked: state.found.includes(trackId) }));
  return state.batch ? { items } : items[0].liked;
}

function matchStrength(ref, row) {
  const recording = positiveId(row.mixsongid) || positiveId(row.add_mixsongid) || positiveId(row.album_audio_id);
  const album = positiveId(row.album_id) || positiveId(row.albuminfo?.id) || positiveId(row.album_info?.album_id);
  if (album && ref.albumId !== '0' && ref.albumId !== album) return 0;
  if (recording && ref.albumAudioId !== '0') return ref.albumAudioId === recording ? 2 : 0;
  if (String(row.hash || '').toLowerCase() !== ref.hash) return 0;
  return album && ref.albumId === album || ref.albumAudioId === '0' && ref.albumId === '0' ? 2 : 1;
}

function startVerification(context, state, writeVer = state.writeVer) {
  if (state.rechecked) return { error: 'UNAVAILABLE' };
  // Ask the Concept reader for the committed list. If it still shows the old
  // state, reopen the owner's favorites index and read again from page one.
  return dispatch(context, { operation: state.operation, ids: state.ids, userid: state.userid,
    tag: state.tag, listid: state.listid, wanted: state.wanted, hops: state.verify ? 4 : state.hops, writeVer, confirmed: state.confirmed,
    stage: state.verify ? 'index' : 'songs', verify: true, rechecked: Boolean(state.verify),
    liteFiles: !state.verify && state.wanted, page: 1, read: 0, found: [], fileids: [] });
}

function cloudError(code) {
  if (code == null || code === 0 || code === '0') return null;
  if ([20017, 20018, 35005].includes(Number(code))) return { error: 'AUTH_EXPIRED' };
  return { error: Number(code) === 20028 ? 'VERIFICATION_REQUIRED' : 'UNAVAILABLE' };
}

function revision(value) {
  const n = Number(value);
  return value != null && value !== '' && typeof value !== 'boolean' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function readSongs(body, state, context) {
  const data = body.data;
  const page = cloudTrackPage(data, state.verify ? undefined : state.indexedCount);
  if (!page) {
    if (state.verify && !state.rechecked) return startVerification(context, state);
    return state.liteFiles ? invalid() : dispatch(context, { ...state, liteFiles: true });
  }
  if (page.listId && page.listId !== state.listid) return invalid();
  if (page.userid && page.userid !== state.userid) return { error: 'AUTH_EXPIRED' };
  const version = page.listVer ?? revision(data?.list_ver ?? body.list_ver);
  if (state.verify && state.rechecked && state.confirmed && version != null && version < state.writeVer) return true;
  if (state.verify && version != null && (state.writeVer != null && version < state.writeVer ||
      state.pageVer != null && version !== state.pageVer)) return startVerification(context, state);
  const { rows, count: total } = page;
  const found = new Set(state.found);
  const fileids = new Set(state.fileids);
  const refs = state.ids.map(decodeTrackId);
  for (const row of rows) {
    if (!row || typeof row !== 'object') return invalid();
    for (let i = 0; i < refs.length; i++) {
      const strength = matchStrength(refs[i], row);
      if (!strength) continue;
      found.add(state.ids[i]);
      if (state.wanted === false && !state.verify) {
        if (strength === 1) return { error: 'UNAVAILABLE' };
        const fileid = positiveId(row.fileid) || positiveId(row.file_id);
        if (!fileid) return invalid();
        fileids.add(fileid);
        // A hash-only ref cannot disambiguate multiple releases of the same file.
        if (fileids.size > 1 && refs[i].albumAudioId === '0') return { error: 'UNAVAILABLE' };
      }
    }
  }
  const read = state.read + rows.length;
  state = { ...state, found: [...found], fileids: [...fileids], read, pageVer: state.pageVer ?? version };
  if (found.size === refs.length) {
    if (state.operation === 'track.liked') return statusResult(state);
    if (state.wanted) return true;
    if (state.verify) return startVerification(context, state);
  }
  const more = total === null ? rows.length === size : read < total;
  if (state.verify && (total != null && read > total || more && rows.length !== size)) return startVerification(context, state);
  if (more) return rows.length ? dispatch(context, { ...state, page: state.page + 1 }) : invalid();
  if (state.operation === 'track.liked') return statusResult(state);
  const liked = found.size > 0;
  if (liked === state.wanted) return true;
  if (state.verify) return startVerification(context, state);
  return dispatch(context, { ...state, stage: state.wanted ? 'metadata' : 'write' });
}

export function onLikeResponse(operation, response, state, context) {
  if (operation !== state.operation) return invalid();
  if (kugouAccount(context)?.userid !== state.userid || sessionTag(context) !== state.tag) return { error: 'AUTH_EXPIRED' };
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 401) return { error: 'AUTH_EXPIRED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (response.status < 200 || response.status >= 300) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return invalid(); }
  if (!body || typeof body !== 'object') return invalid();
  const error = cloudError(body.error_code ?? body.errcode);
  if (error) return error;
  if (Number(body.status) !== 1) return { error: 'UNAVAILABLE' };
  const data = body.data;
  if (state.stage === 'metadata') {
    const ref = decodeTrackId(state.ids[0]);
    const entry = cloudTrackResource(body, ref);
    if (entry.error) return entry;
    return dispatch(context, { ...state, entry, stage: 'write' });
  }
  if (data?.userid != null && String(data.userid) !== state.userid) return { error: 'AUTH_EXPIRED' };
  if (state.stage === 'index') {
    if (!Array.isArray(data?.info)) return invalid();
    const lists = data.info.filter(row => row && !Number(row.is_del) && String(row.type) === '0' && String(row.is_def) === '2' && Number(row.source) !== 2);
    if (lists.length > 1) return invalid();
    if (lists.length) {
      const listid = positiveId(lists[0].listid);
      if (!listid || (positiveId(lists[0].list_create_userid) && String(lists[0].list_create_userid) !== state.userid)) return invalid();
      if (state.verify && listid !== state.listid) return invalid();
      const indexedCount = [0, '0'].includes(lists[0].count) ? 0 : undefined;
      return dispatch(context, { ...state, listid, indexedCount, stage: 'songs', page: 1 });
    }
    if (data.info.length === size) return dispatch(context, { ...state, page: state.page + 1 });
    if (state.operation === 'track.liked') return statusResult(state);
    if (state.verify) return { error: 'UNAVAILABLE' };
    return state.wanted ? { error: 'NOT_FOUND' } : true;
  }
  if (data?.listid != null && String(data.listid) !== state.listid) return invalid();
  if (state.stage === 'songs') return readSongs(body, state, context);
  if (state.stage !== 'write') return invalid();
  const nested = Array.isArray(data) ? data : data?.data ?? data?.info;
  const records = [data, ...(Array.isArray(nested) ? nested : [nested])];
  let writeVer = revision(body.list_ver);
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const error = cloudError(record.error_code ?? record.errcode) ||
      (![1, '1'].includes(record.code) && cloudError(record.code));
    if (error) return error;
    const listid = record.listid ?? record.list_id;
    if (listid != null && String(listid) !== state.listid) return invalid();
    if (record.userid != null && String(record.userid) !== state.userid) return { error: 'AUTH_EXPIRED' };
    const version = revision(record.list_ver);
    if (version != null) writeVer = Math.max(writeVer ?? 0, version);
  }
  const confirmed = state.wanted && confirmsCloudAddition(data, [state.entry], state.listid, state.userid, state.pageVer, writeVer);
  return startVerification(context, { ...state, confirmed }, writeVer);
}
