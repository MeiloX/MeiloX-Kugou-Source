// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount } from './auth.js';
import { signedRequest } from './kugou-api.js';
import { catalogText, toHostTrack } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const cloudRouter = 'cloudlist.service.kugou.com';
const cloudPageSize = 100;
const liked = 'library.likedTracks';
const localPattern = /^cloud:([0-9]+):([0-9]+):([01])$/;
const publicPattern = /^[A-Za-z0-9_-]{1,256}$/;

function integer(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function artwork(raw) {
  if (typeof raw !== 'string') return undefined;
  const url = raw.replace(/^http:/, 'https:').replace(/\{size\}/g, '400');
  return /^https:\/\/(?:[a-z0-9-]+\.)+(?:kugou\.com|kgimg\.com)\//i.test(url) ? url : undefined;
}

function playlistId(row, session) {
  const global = Number(row.type) === 1 ? row.list_create_gid || row.global_collection_id : row.global_collection_id;
  const privateList = Number(row.is_pri) === 1 || (integer(row.type) === 0 && integer(row.is_publish) === 0);
  if (global && publicPattern.test(global) && !privateList) return global;
  if (!session || !/^\d+$/.test(String(row.listid)) || ![0, 1].includes(integer(row.type))) return null;
  return `cloud:${session.userid}:${row.listid}:${row.type}`;
}

function playlist(row, id) {
  const title = catalogText(row?.name);
  if (!id || !title) return null;
  return {
    playlistId: id, title, trackCount: integer(row.count) ?? undefined,
    creatorName: catalogText(row.list_create_username) || undefined, artworkUrl: artwork(row.pic),
    description: catalogText(row.intro, 10000) || undefined,
  };
}

function song(row) {
  if (!row) return null;
  const name = String(row.name || row.filename || '').replace(/\.(mp3|flac|ogg|m4a|wav|ape|aac)$/i, '');
  const split = name.indexOf(' - ');
  const artists = Array.isArray(row.singerinfo) ? row.singerinfo.map(s => s?.name).filter(Boolean) : [];
  if (!artists.length && split > 0) artists.push(name.slice(0, split));
  return toHostTrack({
    ref: { hash: row.hash, albumId: row.album_id || row.albuminfo?.id, albumAudioId: row.mixsongid || row.add_mixsongid || row.album_audio_id },
    title: row.songname || (split >= 0 ? name.slice(split + 3) : name),
    artists, album: row.albuminfo?.name || row.album_name, artworkUrl: artwork(row.cover || row.trans_param?.union_cover),
    durationMs: integer(row.timelen) ?? integer(row.timelength) ?? (integer(row.duration) || 0) * 1000,
  });
}

function libraryIndex(context, state) {
  const session = kugouAccount(context);
  if (!session) return { error: 'AUTH_REQUIRED' };
  const { userid, token } = session;
  return {
    request: signedRequest(context, gateway + '/v8/get_all_list', { plat: 1 }, {
      router: cloudRouter, session,
      body: { userid: integer(userid) ?? userid, token, total_ver: 0, type: 2,
        page: Math.floor(state.index / cloudPageSize) + 1, pagesize: cloudPageSize },
    }),
    state: { ...state, stage: 'libraryIndex' },
  };
}

function tracks(context, state) {
  const local = localPattern.exec(state.id);
  const size = Math.min(state.limit, 50);
  if (local) {
    const session = kugouAccount(context);
    if (!session || session.userid !== local[1]) return { error: 'AUTH_REQUIRED' };
    const body = {
      listid: integer(local[2]) ?? local[2], userid: integer(session.userid) ?? session.userid,
      token: session.token, type: Number(local[3]), page: Math.floor(state.offset / size) + 1,
      pagesize: size, area_code: 1, allplatform: 1, show_cover: 1,
    };
    return {
      request: signedRequest(context, gateway + '/v4/get_list_all_file_v3', { plat: 1 }, { router: cloudRouter, session, body }),
      state: { ...state, stage: 'libraryTracks', size, skip: state.offset % size },
    };
  }
  if (!publicPattern.test(state.id)) return { error: 'NOT_FOUND' };
  return {
    request: signedRequest(context, gateway + '/pubsongs/v2/get_other_list_file_nofilt', {
      area_code: 1, begin_idx: state.offset, plat: 1, type: 1, mode: 1, personal_switch: 1,
      pagesize: size, global_collection_id: state.id,
    }),
    state: { ...state, stage: 'libraryTracks', size, skip: 0 },
  };
}

function start(operation, params, context) {
  const resume = params.$continuation?.state;
  if (resume) return resume.stage === 'libraryTracks' ? tracks(context, resume) : libraryIndex(context, resume);
  const offset = integer(params.cursor) ?? integer(params.offset) ?? 0;
  const limit = Math.max(1, Math.min(100, integer(params.limit) ?? 30));
  const state = { operation, offset, limit, index: operation === liked ? 0 : offset, id: params.playlistId || '' };
  if (operation.startsWith('library.')) return libraryIndex(context, state);
  const local = localPattern.exec(state.id);
  if (local && kugouAccount(context)?.userid !== local[1]) return { error: 'AUTH_REQUIRED' };
  if (operation === 'playlist.get') {
    if (local) return libraryIndex(context, { ...state, index: 0 });
    return tracks(context, { ...state, limit: 1, offset: 0 });
  }
  return tracks(context, state);
}

export const libraryOperations = Object.fromEntries([
  'library.createdPlaylists', 'library.savedPlaylists', liked, 'playlist.get', 'playlist.tracks',
].map(operation => [operation, (params, context) => start(operation, params, context)]));

function continueAt(context, state) {
  // A sparse page may contain only albums or the other ownership type.
  // Continue scanning without emitting an empty intermediate page. Each host
  // segment allows four HTTP requests, including the initial request.
  if ((state.hops || 1) >= 4) {
    return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: { ...state, hops: 1 } };
  }
  const next = { ...state, hops: (state.hops || 1) + 1 };
  return next.stage === 'libraryTracks' ? tracks(context, next) : libraryIndex(context, next);
}

function projectIndex(data, state, context) {
  const session = kugouAccount(context);
  if (!session) return { error: 'AUTH_REQUIRED' };
  if (data.userid != null && String(data.userid) !== session.userid) return { error: 'AUTH_EXPIRED' };
  const rows = data.info;
  if (!Array.isArray(rows)) return { error: 'INVALID_RESPONSE' };
  const base = state.index - state.index % cloudPageSize;
  const items = [];
  let i = state.index % cloudPageSize;
  for (; i < rows.length; i++) {
    const row = rows[i];
    if (!row || Number(row.source) === 2) continue; // An album subscription occupies a cloud-list slot.
    if (state.operation === liked) {
      if (integer(row.is_def) !== 2 || integer(row.type) !== 0 || !/^\d+$/.test(String(row.listid))) continue;
      return continueAt(context, { ...state, stage: 'libraryTracks', id: `cloud:${session.userid}:${row.listid}:0` });
    }
    const id = playlistId(row, session);
    const value = playlist(row, id);
    if (!value) continue;
    if (state.operation === 'playlist.get') {
      if (state.id === id) return value;
      continue;
    }
    const wanted = state.operation === 'library.savedPlaylists' ? 1 : 0;
    if (integer(row.type) !== wanted || (wanted === 0 && integer(row.is_def) === 2)) continue;
    items.push({ type: 'playlist', playlist: value });
    if (items.length === state.limit) { i++; break; }
  }
  const next = base + i;
  const more = i < rows.length || rows.length === cloudPageSize;
  if (items.length) return { items, hasMore: more, nextCursor: more ? String(next) : null };
  if (more) return continueAt(context, { ...state, index: next });
  return state.operation === 'playlist.get' ? { error: 'NOT_FOUND' } : { items: [], hasMore: false };
}

function projectTracks(data, state, context) {
  if (state.operation === 'playlist.get') {
    const info = data.list_info;
    if (!info || info.global_collection_id !== state.id) return { error: 'NOT_FOUND' };
    return playlist(info, state.id) || { error: 'INVALID_RESPONSE' };
  }
  const rows = data.songs ?? data.info ?? data.list;
  if (!Array.isArray(rows)) return { error: 'INVALID_RESPONSE' };
  const items = rows.slice(state.skip).map(song).filter(Boolean);
  const next = state.offset - state.skip + rows.length;
  const count = integer(data.count);
  const more = next > state.offset && (count === null ? rows.length === state.size : next < count);
  if (!items.length && more) return continueAt(context, { ...state, offset: next });
  return {
    items: state.operation === liked ? items.map(track => ({ type: 'track', track })) : items,
    hasMore: more, nextCursor: more ? String(next) : null,
  };
}

export function onLibraryResponse(operation, response, state, context) {
  if (response.status === 0) return { error: response.error === 'TIMEOUT' ? 'TIMEOUT' : response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : 'NETWORK' };
  if (response.status === 401) return { error: kugouAccount(context) ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  if (response.status < 200 || response.status >= 300) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return { error: 'INVALID_RESPONSE' }; }
  if (!body || typeof body !== 'object') return { error: 'INVALID_RESPONSE' };
  if (Number(body.status) !== 1) {
    if (Number(body.error_code) === 20017) return { error: kugouAccount(context) ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED' };
    if (Number(body.error_code) === 20010 && body.errmsg === 'get other list file fail') return { error: 'NOT_FOUND' };
    return { error: 'UNAVAILABLE' };
  }
  if (!body.data || typeof body.data !== 'object' || state.operation !== operation) return { error: 'INVALID_RESPONSE' };
  return state.stage === 'libraryIndex' ? projectIndex(body.data, state, context) : projectTracks(body.data, state, context);
}
