// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount } from './auth.js';
import { recordingRequest, recordingTrack, signedRequest } from './kugou-api.js';
import { artwork, trackArtwork, catalogText, positiveId, toHostTrack } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const cloudRouter = 'cloudlist.service.kugou.com';
const cloudPageSize = 100;
const ownedTrackPageSize = 200;
const liked = 'library.likedTracks';
const localPattern = /^cloud:([0-9]+):([0-9]+):([01])$/;
const publicPattern = /^[A-Za-z0-9_-]{1,256}$/;

function integer(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function playlistId(row, session) {
  const global = Number(row.type) === 1 ? row.list_create_gid || row.global_collection_id : row.global_collection_id;
  const privateList = Number(row.is_pri) === 1 || (integer(row.type) === 0 && integer(row.is_publish) === 0);
  if (global && publicPattern.test(global) && !privateList) return global;
  if (!session || !/^\d+$/.test(String(row.listid)) || ![0, 1].includes(integer(row.type))) return null;
  return `cloud:${session.userid}:${row.listid}:${row.type}`;
}

export function ownsPlaylist(row, session, fromLibrary = false) {
  if (!session || integer(row?.type) !== 0 || integer(row.source) === 2 || !positiveId(row.listid)) return false;
  const creator = positiveId(row.list_create_userid);
  return creator ? creator === session.userid : fromLibrary;
}

export function playlist(row, id, session, fromLibrary = false) {
  const title = catalogText(row?.name);
  if (!id || !title) return null;
  return {
    playlistId: id, title, trackCount: integer(row.count) ?? undefined,
    editableActions: ownsPlaylist(row, session, fromLibrary) && !Number(row.is_def)
      ? ['addTracks', 'removeTracks', 'reorderTracks', 'update', 'delete'] : undefined,
    creatorName: catalogText(row.list_create_username) || undefined, artworkUrl: artwork(row.pic),
    description: catalogText(row.intro, 10000) || undefined,
  };
}

function song(row) {
  if (!row || typeof row !== 'object') return null;
  const name = catalogText(row.name || row.filename, 2000).replace(/\.(mp3|flac|ogg|m4a|wav|ape|aac)$/i, '');
  const split = name.indexOf(' - ');
  const authors = row.singerinfo ?? row.authors;
  const artists = [];
  for (const value of Array.isArray(authors) ? authors : []) {
    const author = value?.base || value;
    const name = catalogText(author?.name || author?.author_name);
    if (name) artists.push({ name, artistId: positiveId(author.id) || positiveId(author.author_id) });
    if (artists.length === 50) break;
  }
  if (!artists.length) {
    const artistName = catalogText(row.singername || row.author_name || (split > 0 ? name.slice(0, split) : ''));
    if (artistName) artists.push({ name: artistName, artistId: positiveId(row.singerid) || positiveId(row.author_id) });
  }
  const release = row.albuminfo || row.album_info;
  const albumId = positiveId(row.album_id) || positiveId(release?.id) || positiveId(release?.album_id);
  const hash = typeof row.hash === 'string' && /^[0-9a-f]{32}$/i.test(row.hash) ? row.hash.toLowerCase() : '';
  return {
    ref: { hash, albumId, albumAudioId: positiveId(row.mixsongid) || positiveId(row.add_mixsongid) || positiveId(row.album_audio_id) },
    title: catalogText(row.songname || (split >= 0 ? name.slice(split + 3) : name)),
    artists, album: { albumId, title: catalogText(release?.name || release?.album_name || row.album_name) },
    artworkUrl: trackArtwork(row),
    durationMs: integer(row.timelen) ?? integer(row.timelength) ?? (integer(row.duration) || 0) * 1000,
  };
}

function needsRecording(song, ownCloud) {
  return song.ref.albumAudioId && (ownCloud || !song.ref.hash || !song.title || !song.artworkUrl || !song.album.albumId || !song.album.title ||
    !song.artists.length || song.artists.some(credit => !credit.artistId));
}

function enrichSong(song, recordings) {
  let detail = recordingTrack(recordings, song.ref);
  if (!detail && positiveId(song.ref.albumId) && positiveId(song.ref.albumAudioId) && song.title && song.artists.length) {
    const current = recordingTrack(recordings, { albumId: song.ref.albumId, albumAudioId: song.ref.albumAudioId });
    if (current?.title === song.title && current.artists.some(artist => song.artists.some(saved =>
      artist.artistId && saved.artistId ? artist.artistId === saved.artistId : artist.name === saved.name))) {
      detail = current;
    }
  }
  if (!detail) return song;
  const ref = detail.ref;
  return {
    ref, title: detail.title || song.title,
    artists: detail.artists.length && (!song.artists.length || detail.artists.some(credit => credit.artistId))
      ? detail.artists : song.artists,
    album: { albumId: ref.albumId, title: detail.album?.title || song.album.title },
    artworkUrl: detail.artworkUrl || song.artworkUrl, durationMs: detail.durationMs || song.durationMs,
  };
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
  const size = local?.[3] === '0' && state.operation === 'playlist.tracks'
    ? state.cloudSize ?? ownedTrackPageSize : Math.min(state.limit, 50);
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

function ownGlobalId(id, session) {
  const owner = /^collection_\d+_(\d+)_\d+_0$/.exec(id);
  return Boolean(session && owner && owner[1] === session.userid);
}

function start(operation, params, context) {
  const resume = params.$continuation?.state;
  if (resume) return resumeLibrary(context, resume);
  const offset = integer(params.cursor) ?? integer(params.offset) ?? 0;
  const limit = Math.max(1, Math.min(100, integer(params.limit) ?? 30));
  const state = { operation, offset, limit, index: operation === liked ? 0 : offset, id: params.playlistId || '' };
  if (operation.startsWith('library.')) {
    return libraryIndex(context, { ...state, metadataOnly: operation === liked && params.metadataOnly === true });
  }
  const local = localPattern.exec(state.id);
  if (local && kugouAccount(context)?.userid !== local[1]) return { error: 'AUTH_REQUIRED' };
  if (local?.[3] === '0' && operation === 'playlist.tracks') {
    const capped = /^(\d+):([1-9]\d{0,2})$/.exec(params.cursor);
    if (capped) {
      state.offset = integer(capped[1]);
      state.cloudSize = Number(capped[2]);
      if (state.offset == null || state.cloudSize > ownedTrackPageSize) return { error: 'INVALID_RESPONSE' };
    }
  }
  if (operation === 'playlist.get') {
    if (local || ownGlobalId(state.id, kugouAccount(context))) return libraryIndex(context, { ...state, index: 0 });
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
  return resumeLibrary(context, next);
}

function resumeLibrary(context, state) {
  const local = localPattern.exec(state.id);
  if (local && kugouAccount(context)?.userid !== local[1]) return { error: 'AUTH_REQUIRED' };
  if (state.stage === 'libraryTracks') return tracks(context, state);
  if (state.stage === 'libraryRecordings') {
    return { request: recordingRequest(context, state.ids), state };
  }
  return libraryIndex(context, state);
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
    if (!row || Number(row.source) === 2 || Number(row.is_del)) continue; // Album subscriptions share the list index.
    if (state.operation === liked) {
      if (integer(row.is_def) !== 2 || integer(row.type) !== 0 || !/^\d+$/.test(String(row.listid))) continue;
      const id = `cloud:${session.userid}:${row.listid}:0`;
      if (state.metadataOnly) return playlist(row, id, session, true) || { error: 'INVALID_RESPONSE' };
      return continueAt(context, { ...state, stage: 'libraryTracks', id });
    }
    const id = playlistId(row, session);
    if (state.operation === 'playlist.get') {
      const local = localPattern.exec(state.id);
      const matches = local ? String(row.listid) === local[2] && String(row.type) === local[3] :
        id === state.id || ownsPlaylist(row, session, true) && row.global_collection_id === state.id;
      if (matches) return playlist(row, state.id, session, true) || { error: 'INVALID_RESPONSE' };
      continue;
    }
    const value = playlist(row, id, session, true);
    if (!value) continue;
    const wanted = state.operation === 'library.savedPlaylists' ? 1 : 0;
    if (integer(row.type) !== wanted || (wanted === 0 && integer(row.is_def) === 2)) continue;
    items.push({ type: 'playlist', playlist: value });
    if (items.length === state.limit) { i++; break; }
  }
  const next = base + i;
  const more = i < rows.length || rows.length === cloudPageSize;
  if (items.length) return { items, hasMore: more, nextCursor: more ? String(next) : null };
  if (more) return continueAt(context, { ...state, index: next });
  if (state.operation !== 'playlist.get') return { items: [], hasMore: false };
  if (state.publicDetail) return state.publicDetail;
  if (!localPattern.test(state.id)) return tracks(context, { ...state, limit: 1, offset: 0, checkedIndex: true });
  return { error: 'NOT_FOUND' };
}

export function cloudTrackPage(data, indexedCount) {
  if (!data || typeof data !== 'object') return null;
  const root = data.data && !Array.isArray(data.data) && typeof data.data === 'object' ? data.data : data;
  const info = root.list_info ?? root.listInfo;
  const rawCount = root.count ?? info?.count ?? root.total;
  const count = integer(rawCount);
  if (rawCount != null && (count == null || typeof rawCount === 'boolean')) return null;
  const values = Array.isArray(root) ? root : root.songs ?? root.info ?? root.list ?? root.lists ?? root.data;
  // Known-empty owned lists can omit the array. A malformed non-empty page
  // must never prove that a removal succeeded.
  const rows = values ?? (count === 0 || count === null && indexedCount === 0 ? [] : null);
  return Array.isArray(rows) ? { rows, count, listId: positiveId(root.listid ?? info?.listid),
    listVer: integer(root.list_ver ?? info?.list_ver), userid: positiveId(root.userid) } : null;
}

function projectTracks(data, state, context) {
  if (state.operation === 'playlist.get') {
    const info = data.list_info;
    if (!info || info.global_collection_id !== state.id) return { error: 'NOT_FOUND' };
    const value = playlist(info, state.id, null);
    if (!value) return { error: 'INVALID_RESPONSE' };
    const session = kugouAccount(context);
    const creator = positiveId(info.list_create_userid ?? info.create_userid);
    if (!state.checkedIndex && session && creator === session.userid) {
      return continueAt(context, { ...state, stage: 'libraryIndex', index: 0, publicDetail: value });
    }
    return value;
  }
  const raw = cloudTrackPage(data);
  if (!raw) return { error: 'INVALID_RESPONSE' };
  const { rows, count } = raw;
  const local = localPattern.exec(state.id);
  if (local && (raw.listId && raw.listId !== local[2] || raw.userid && raw.userid !== local[1])) return { error: 'INVALID_RESPONSE' };
  if (local?.[3] === '0' && state.operation === 'playlist.tracks') {
    if (state.offset === state.skip && rows.length > 0 && rows.length < state.size && count > rows.length) {
      state = { ...state, cloudSize: rows.length };
      if (state.skip >= rows.length) return continueAt(context, state);
    }
    const positions = rows.map(row => integer(row?.sort));
    if (positions.every(position => position !== null) && new Set(positions).size === rows.length) {
      rows.sort((left, right) => Number(left.sort) - Number(right.sort));
    }
  }
  const selected = rows.slice(state.skip, state.skip + Math.min(state.limit, 50));
  const songs = selected.map(song).filter(Boolean);
  const next = state.offset + selected.length;
  const more = selected.length > 0 && (state.skip + selected.length < rows.length ||
    (count === null ? rows.length === state.size : next < count));
  const page = { songs, next, more };
  const ownCloud = localPattern.test(state.id) || ownGlobalId(state.id, kugouAccount(context));
  const ids = [...new Set(songs.filter(song => needsRecording(song, ownCloud)).map(song => song.ref.albumAudioId))];
  if (ids.length) return continueAt(context, { ...state, stage: 'libraryRecordings', page, ids });
  return finishTracks(context, state, page);
}

function finishTracks(context, state, page, recordings = []) {
  const items = page.songs.map(song => toHostTrack(enrichSong(song, recordings))).filter(Boolean);
  if (!items.length && page.more) {
    const { page: completed, ...next } = state;
    return continueAt(context, { ...next, stage: 'libraryTracks', offset: page.next });
  }
  return {
    items: state.operation === liked ? items.map(track => ({ type: 'track', track })) : items,
    hasMore: page.more, nextCursor: page.more ? state.cloudSize ? `${page.next}:${state.cloudSize}` : String(page.next) : null,
  };
}

export function onLibraryResponse(operation, response, state, context) {
  if (state.operation !== operation) return { error: 'INVALID_RESPONSE' };
  const local = localPattern.exec(state.id);
  if (local && kugouAccount(context)?.userid !== local[1]) return { error: 'AUTH_REQUIRED' };
  if (state.stage === 'libraryRecordings') {
    // Metadata enrichment is optional. Deleted recordings and a temporary
    // catalog failure must not hide the other songs already read from a list.
    let body;
    if (response.status === 200) {
      try { body = JSON.parse(response.body); } catch { /* Use the playlist metadata. */ }
    }
    const recordings = Number(body?.status) === 1 && Array.isArray(body.data) ? body.data : [];
    return finishTracks(context, state, state.page, recordings);
  }
  if (state.stage === 'libraryIndex' && state.operation === 'playlist.get' && !localPattern.test(state.id) &&
      (response.error || !(response.status >= 200 && response.status < 300))) {
    return state.publicDetail || tracks(context, { ...state, limit: 1, offset: 0, checkedIndex: true });
  }
  if (response.status === 0) return { error: response.error === 'TIMEOUT' ? 'TIMEOUT' : response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : 'NETWORK' };
  if (response.status === 401) return { error: kugouAccount(context) ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  if (response.status < 200 || response.status >= 300) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return { error: 'INVALID_RESPONSE' }; }
  if (!body || typeof body !== 'object') return { error: 'INVALID_RESPONSE' };
  if (Number(body.status) !== 1) {
    if (state.stage === 'libraryIndex' && state.operation === 'playlist.get' && !localPattern.test(state.id)) {
      return state.publicDetail || tracks(context, { ...state, limit: 1, offset: 0, checkedIndex: true });
    }
    if ([20017, 20018, 35005].includes(Number(body.error_code))) return { error: kugouAccount(context) ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED' };
    if (Number(body.error_code) === 20028) return { error: 'VERIFICATION_REQUIRED' };
    if (Number(body.error_code) === 20010 && body.errmsg === 'get other list file fail') return { error: 'NOT_FOUND' };
    return { error: 'UNAVAILABLE' };
  }
  if (!body.data || typeof body.data !== 'object') return { error: 'INVALID_RESPONSE' };
  return state.stage === 'libraryIndex' ? projectIndex(body.data, state, context) : projectTracks(body.data, state, context);
}
