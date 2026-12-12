// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount } from './auth.js';
import { encryptedCloudRequest, encryptedCloudResponse } from './collections.js';
import { cloudTrackResource, md5Hex, recordingRequest, signedRequest, trackRequest } from './kugou-api.js';
import { cloudTrackPage, ownsPlaylist, playlist, playlistId } from './library.js';
import { confirmsCloudAddition, decodeTrackId, positiveId } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const cloud = 'cloudlist.service.kugou.com';
const indexPageSize = 100;
const trackPageSize = 200;
const localId = /^cloud:([0-9]+):([0-9]+):([01])$/;
const trackEdits = ['playlist.addTracks', 'playlist.removeTracks', 'playlist.reorderTracks'];
const failure = error => ({ error });
const invalid = () => failure('INVALID_RESPONSE');
const conflict = () => failure('UNAVAILABLE');

function number(value) {
  if (value == null || value === '' || typeof value === 'boolean') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function tag(session) {
  return session && md5Hex(JSON.stringify([session.userid, session.token]));
}

function cloudPost(context, session, path, body, query = {}, router = cloud) {
  return signedRequest(context, gateway + path, query, { session, router, body });
}

function httpResult(response) {
  if (response.error) return failure(response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error);
  if (response.status === 401) return failure('AUTH_EXPIRED');
  if (response.status === 403) return failure('PERMISSION_DENIED');
  if (response.status === 404) return failure('NOT_FOUND');
  if (!(response.status >= 200 && response.status < 300)) return failure('NETWORK');
  let body;
  try { body = JSON.parse(response.body); } catch { return invalid(); }
  const code = number(body?.error_code ?? body?.errcode);
  if (code === 20017 || code === 20018 || code === 35005) return failure('AUTH_EXPIRED');
  if (code === 20028) return failure('VERIFICATION_REQUIRED');
  if (body?.status == null) return invalid();
  if (Number(body.status) === 1 && Number(body.error_code ?? body.errcode ?? 0) === 0) return body;
  return conflict();
}

function first(operation, params, context) {
  const session = kugouAccount(context);
  if (!session) return failure('AUTH_REQUIRED');
  const { $continuation, ...input } = params;
  if (operation === 'playlist.addTracks' && Array.isArray(input.trackIds)) input.trackIds = [...new Set(input.trackIds)];
  if ($continuation) {
    if (!$continuation.effect?.ok || $continuation.state?.tag !== tag(session)) return failure('AUTH_EXPIRED');
    return advance(operation, input, $continuation.state, context, 0);
  }
  if (operation === 'playlist.create') {
    if (input.type && input.type !== 'NORMAL') return failure('UNSUPPORTED');
  } else {
    const local = localId.exec(input.playlistId);
    if (local && (local[1] !== session.userid || local[3] !== '0')) return failure('PERMISSION_DENIED');
    if (!local && (typeof input.playlistId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(input.playlistId))) return failure('NOT_FOUND');
  }
  if ((operation === 'playlist.create' || input.title !== undefined) &&
      (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 1000)) return failure('UNSUPPORTED');
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 10000)) return failure('UNSUPPORTED');
  if (operation === 'playlist.update' && input.title == null && input.description == null) return failure('UNSUPPORTED');
  if (trackEdits.includes(operation)) {
    if (!Array.isArray(input.trackIds) || input.trackIds.length > 1000 || input.trackIds.some(id => !decodeTrackId(id))) {
      return failure('UNSUPPORTED');
    }
  }
  if (operation === 'playlist.create') input.title = input.title.trim();
  return advance(operation, input, { tag: tag(session), stage: 'index', page: 1 }, context, 0);
}

export const playlistEditOperations = Object.fromEntries([
  'playlist.create', 'playlist.update', 'playlist.delete', ...trackEdits,
].map(operation => [operation, (params, context) => first(operation, params, context)]));

function advance(operation, input, state, context, hops) {
  // Leave room for the add request immediately after a metadata read. Large
  // trackIds stay in the original host parameters, outside continuation state.
  if (hops >= 4 || state.stage === 'metadata' && hops >= 3) {
    return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: state,
      retryAfterMs: state.verifying && state.page === 1 ? 350 : undefined };
  }
  const session = kugouAccount(context);
  if (!session || tag(session) !== state.tag) return failure('AUTH_EXPIRED');
  const uid = number(session.userid) ?? session.userid;
  const credentials = { userid: uid, token: session.token };
  const since = { last_time: Math.floor(Date.now() / 1000), last_area: 'gztx' };
  let request;
  let key;
  switch (state.stage) {
    case 'index':
      request = cloudPost(context, session, '/v8/get_all_list', {
        ...credentials, type: 2, total_ver: 0, page: state.page, pagesize: indexPageSize,
      }, { plat: 1 });
      break;
    case 'create':
      request = cloudPost(context, session, '/cloudlist.service/v5/add_list', {
        ...credentials, total_ver: 0, name: input.title, type: 0, source: 1,
        list_create_userid: 0, list_create_listid: 0, is_pri: input.privacy ? 1 : 0, from_shupinmv: 0, list_create_gid: '',
      }, since, null);
      break;
    case 'tracks':
      request = cloudPost(context, session, state.liteFiles ? '/cloudlist.service/v4/get_list_all_file' : '/v4/get_list_all_file_v3', {
        ...credentials, listid: state.listId, type: 0, page: state.page, pagesize: trackPageSize,
        area_code: 1, allplatform: 1, show_cover: 1, show_relate_goods: 0,
      }, { plat: 1 }, state.liteFiles ? null : cloud);
      break;
    case 'metadata': {
      const refs = state.batch.map(i => decodeTrackId(input.trackIds[i]));
      request = refs.length === 1 ? trackRequest(context, refs[0]) : recordingRequest(context, refs.map(r => r.albumAudioId));
      break;
    }
    case 'add':
      request = cloudPost(context, session, '/cloudlist.service/v4/add_song', {
        ...credentials, listid: state.listId, list_ver: 0, type: 0,
        slow_upload: 1, scene: 'false;null', data: state.resources,
      }, since, null);
      break;
    case 'remove':
      request = cloudPost(context, session, '/v4/delete_songs', {
        ...credentials, listid: state.listId, list_ver: 0, type: 0,
        data: state.fileIds.map(fileid => ({ fileid })),
      });
      break;
    case 'delete':
      request = cloudPost(context, session, '/cloudlist.service/v3/delete_list', {
        ...credentials, listid: state.listId, total_ver: 0, type: 0,
      }, {}, null);
      break;
    default: {
      let path, body;
      if (state.stage === 'update') {
        path = '/v1/modify_list';
        body = { listid: state.listId, type: 0, total_ver: state.totalVer, sort: state.sort, tags: state.tags,
          name: input.title ?? state.name, intro: input.description ?? state.intro };
      } else if (state.stage === 'reorder') {
        path = '/v1/modify_song_sort';
        body = { listid: state.listId, list_ver: state.listVer, type: 0,
          data: state.fileIds.map((fileid, sort) => ({ fileid, sort })) };
      } else return invalid();
      const encrypted = encryptedCloudRequest(context, session, path, body);
      if (encrypted.error) return encrypted;
      ({ request, key } = encrypted);
    }
  }
  // The cloud write payload can be discarded as soon as it is sent.
  const { resources, ...carry } = state;
  return { request, state: { ...carry, operation, input, hops: hops + 1, key } };
}

function matchesList(row, id, session) {
  const local = localId.exec(id);
  return local ? local[1] === session.userid && String(row.listid) === local[2] && String(row.type) === local[3] :
    row.global_collection_id === id || row.list_create_gid === id;
}

function recheckWrite(state) {
  if (state.rechecked) return conflict();
  const next = { tag: state.tag, listId: state.listId, stage: state.stage, rechecked: true, page: 1 };
  if (state.stage === 'tracks' && state.verifying) {
    Object.assign(next, { verifying: true, fileIds: state.fileIds });
  } else if (state.stage === 'index' && (state.updated || state.deleted)) {
    Object.assign(next, { updated: state.updated, deleted: state.deleted, created: state.created });
  } else return invalid();
  return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: next, retryAfterMs: 1000 };
}

function indexPage(operation, input, state, body, context, hops) {
  const session = kugouAccount(context);
  const data = body.data;
  if (!Array.isArray(data?.info)) return invalid();
  if (data.userid != null && String(data.userid) !== session.userid) return failure('AUTH_EXPIRED');
  const totalVer = number(data.total_ver ?? data.totalVer ?? data.list_ver ?? body.total_ver) ?? state.createVer;
  if (state.page > 1 && state.totalVer !== undefined && state.totalVer !== totalVer) return conflict();
  let target;
  const before = state.before || [];
  const found = state.found || [];
  for (const row of data.info) {
    const listId = number(row?.listid);
    if (!listId) continue;
    if (operation === 'playlist.create' && !state.created) {
      before.push(listId);
      continue;
    }
    if (!ownsPlaylist(row, session, true) || Number(row.is_def) || Number(row.is_del)) {
      if (state.createdPlaylist && listId === state.listId && number(row.type) === 0) return conflict();
      continue;
    }
    if (operation === 'playlist.create' && !state.listId) {
      if (row.name === input.title && !before.includes(listId)) found.push(listId);
    } else if (state.listId ? listId === state.listId : matchesList(row, input.playlistId, session)) {
      target = row;
      break;
    }
  }
  const next = { ...state, totalVer, before, found };
  if (target) {
    if (state.deleted) return recheckWrite(state);
    if (operation === 'playlist.create' && (!state.created || target.name !== input.title ||
        (target.is_pri != null && Number(target.is_pri) !== Number(Boolean(input.privacy))))) {
      if (state.created && !state.rechecked) return advance(operation, input, { ...state, page: 1, totalVer: undefined, rechecked: true }, context, hops);
      return conflict();
    }
    const id = playlistId(target, session);
    const list = playlist(target, id, session, true);
    if (!list) return invalid();
    if (state.updated) {
      if (input.title !== undefined && target.name !== input.title || input.description !== undefined && (target.intro || '') !== input.description) return recheckWrite(state);
      return operation === 'playlist.create' ? list : true;
    }
    const stable = { tag: state.tag, listId: number(target.listid), totalVer };
    if (operation === 'playlist.create' && (!input.description || target.intro === input.description)) return list;
    if (operation === 'playlist.delete') return advance(operation, input, { ...stable, stage: 'delete' }, context, hops);
    if (operation === 'playlist.update' || operation === 'playlist.create') {
      if (totalVer === undefined) return invalid();
      return advance(operation, input, { ...stable, stage: 'update', name: target.name, intro: target.intro,
        sort: number(target.sort), tags: target.tags, created: state.created }, context, hops);
    }
    return advance(operation, input, { ...stable, stage: 'tracks', page: 1, indexedCount: number(target.count) }, context, hops);
  }
  if (data.info.length >= indexPageSize) return advance(operation, input, { ...next, page: state.page + 1 }, context, hops);
  if (state.deleted) return true;
  if (state.created && state.createdPlaylist && !state.updated) return state.createdPlaylist;
  if (operation !== 'playlist.create') return failure('PERMISSION_DENIED');
  if (!state.created) return advance(operation, input, { ...next, stage: 'create' }, context, hops);
  if (!state.listId && found.length === 1) {
    return advance(operation, input, { tag: state.tag, stage: 'index', page: 1, listId: found[0], created: true }, context, hops);
  }
  if (found.length > 1) return conflict();
  // add_list can commit before get_all_list publishes its next revision. Only
  // rescan the owner's index; never repeat the write or reuse a preexisting ID.
  if (!state.rechecked) return advance(operation, input, { ...state, page: 1, totalVer: undefined, found: [], rechecked: true }, context, hops);
  return conflict();
}

function rowMatches(row, ref) {
  const recording = positiveId(row.mixsongid) || positiveId(row.add_mixsongid) || positiveId(row.album_audio_id);
  const album = positiveId(row.album_id) || positiveId(row.albuminfo?.id);
  if (positiveId(ref.albumId) && album && album !== ref.albumId) return false;
  if (positiveId(ref.albumAudioId)) return recording === ref.albumAudioId;
  return typeof row.hash === 'string' && row.hash.toLowerCase() === ref.hash && (!positiveId(ref.albumId) || ref.albumId === album);
}

function metadataBatch(operation, input, state, context, hops) {
  if (!state.pending.length) {
    return verifyAddedTracks(operation, input, state, context, hops);
  }
  const next = state.pending[0];
  const hasRecording = i => positiveId(decodeTrackId(input.trackIds[i]).albumAudioId);
  // The hash-only endpoint handles a single older playlist record.
  const firstHashOnly = state.pending.findIndex(i => !hasRecording(i));
  const count = !hasRecording(next) ? 1 : Math.min(firstHashOnly < 0 ? state.pending.length : firstHashOnly, 100);
  return advance(operation, input, { ...state, stage: 'metadata', batch: state.pending.slice(0, count),
    pending: state.pending.slice(count) }, context, hops);
}

function verifyAddedTracks(operation, input, state, context, hops) {
  if (state.rechecked) return conflict();
  // The Concept writer and reader use the owner's numeric list ID. A stale
  // snapshot may be read once more, without re-entering the mutation stages.
  return advance(operation, input, { tag: state.tag, listId: state.listId, writeVer: state.writeVer, confirmed: state.confirmed,
    stage: 'tracks', page: 1, liteFiles: !state.verifying, verifying: true, rechecked: Boolean(state.verifying) }, context, hops);
}

function trackPage(operation, input, state, body, context, hops) {
  const verifyingAdd = state.verifying && operation === 'playlist.addTracks';
  const raw = cloudTrackPage(body.data, state.verifying ? undefined : state.indexedCount);
  if (!raw) {
    if (verifyingAdd && !state.rechecked) return verifyAddedTracks(operation, input, state, context, hops);
    // The Lite cloud reader also serves this list by its owner-local ID.
    // An ambiguous v3 page cannot establish membership on its own.
    return state.liteFiles ? invalid() : advance(operation, input, { ...state, liteFiles: true }, context, hops);
  }
  if (raw.listId && raw.listId !== String(state.listId)) return invalid();
  if (raw.userid && raw.userid !== kugouAccount(context).userid) return failure('AUTH_EXPIRED');
  const { rows } = raw;
  const total = raw.count ?? number(body.total);
  const version = raw.listVer ?? number(body.list_ver);
  if (verifyingAdd && version !== undefined && state.writeVer !== undefined && version < state.writeVer) {
    if (state.rechecked && state.confirmed) return true;
    return verifyAddedTracks(operation, input, state, context, hops);
  }
  const listVer = state.listVer ?? version;
  if (version !== undefined && version !== listVer) {
    return verifyingAdd ? verifyAddedTracks(operation, input, state, context, hops) : conflict();
  }
  const refs = input.trackIds.map(decodeTrackId);
  const reorder = operation === 'playlist.reorderTracks';
  const remove = operation === 'playlist.removeTracks';
  const matches = state.matches || {};
  const fileIds = state.fileIds || [];
  const used = new Set(fileIds);
  for (let offset = 0; offset < rows.length; offset++) {
    const row = rows[offset];
    if (!row) return invalid();
    const fileId = number(row.fileid ?? row.file_id);
    if (state.verifying && remove) {
      if (!fileId) return invalid();
      if (fileIds.includes(fileId)) return recheckWrite(state);
      continue;
    }
    if (state.verifying && reorder) {
      const index = number(row.sort) ?? ((state.page - 1) * trackPageSize + offset);
      if (!fileId || index in matches) return invalid();
      if (fileIds[index] !== fileId) return recheckWrite(state);
      matches[index] = true;
      continue;
    }
    const i = refs.findIndex((ref, i) => !(i in matches) && rowMatches(row, ref));
    if (i < 0) {
      if (reorder) return conflict();
      continue;
    }
    if (reorder || remove) {
      if (!fileId || used.has(fileId)) return invalid();
      matches[i] = fileId;
      used.add(fileId);
      fileIds.push(fileId);
    } else {
      matches[i] = true;
    }
  }
  const seen = (state.page - 1) * trackPageSize + rows.length;
  const more = total === undefined ? rows.length >= trackPageSize : seen < total;
  if (more && rows.length !== trackPageSize) {
    return verifyingAdd ? verifyAddedTracks(operation, input, state, context, hops) : conflict();
  }
  if (more) return advance(operation, input, { ...state, page: state.page + 1, listVer, matches, fileIds }, context, hops);
  if (reorder && seen !== refs.length) return conflict();
  if (state.verifying && (reorder || remove)) {
    return reorder && Object.keys(matches).length !== refs.length ? conflict() : true;
  }
  if (reorder || remove) {
    const ordered = input.trackIds.map((_, i) => matches[i]).filter(fileId => fileId != null);
    if (reorder && ordered.length !== refs.length) return conflict();
    if (!ordered.length) return true;
    if (reorder && listVer === undefined) return invalid();
    return advance(operation, input, { tag: state.tag, listId: state.listId, listVer, fileIds: ordered,
      stage: reorder ? 'reorder' : 'remove' }, context, hops);
  }
  const missing = input.trackIds.map((_, i) => i).filter(i => !(i in matches));
  if (!missing.length) return true;
  if (verifyingAdd) return verifyAddedTracks(operation, input, state, context, hops);
  return metadataBatch(operation, input, { tag: state.tag, listId: state.listId, listVer, pending: missing }, context, hops);
}

function trackMetadata(operation, input, state, body, context, hops) {
  const resources = [];
  for (const i of state.batch) {
    const ref = decodeTrackId(input.trackIds[i]);
    const entry = cloudTrackResource(body, ref);
    if (entry.error) return entry;
    resources.push(entry);
  }
  const expected = resources.map(({ hash, mixsongid, album_id }) => ({ hash, mixsongid, album_id }));
  return advance(operation, input, { ...state, stage: 'add', resources, expected }, context, hops);
}

// v5 add_list returns the new owner-local ID in data, data.info or
// data.data. Cloud-list revisions can live outside the nested row.
function writeReceipt(data, userid) {
  if (!data || typeof data !== 'object') return {};
  const nested = data.info ?? data.data ?? data;
  const row = Array.isArray(nested) ? (nested.length === 1 ? nested[0] : null) : nested;
  const records = Array.isArray(nested) ? [data, ...nested] : [data, row];
  let listId;
  for (const record of records) {
    if (record?.userid != null && String(record.userid) !== userid) return failure('AUTH_EXPIRED');
    if (record?.code != null && ![0, 1].includes(number(record.code)) ||
        [record?.error_code, record?.errcode].some(code => code != null && number(code) !== 0)) return conflict();
    const target = number(record?.listid ?? record?.list_id);
    if (target && listId && target !== listId) return conflict();
    if (target) listId = target;
  }
  return {
    row, listId,
    listVer: number(row?.list_ver ?? data.list_ver), totalVer: number(data.total_ver ?? row?.total_ver),
  };
}

export function onPlaylistEditResponse(operation, response, stored, context) {
  const { operation: owner, input, hops, key, ...state } = stored;
  const session = kugouAccount(context);
  if (!session || state.tag !== tag(session)) return failure('AUTH_EXPIRED');
  if (owner !== operation) return invalid();
  const body = key ? encryptedCloudResponse(response, key) : httpResult(response);
  if (body.error) return body;
  if (state.stage === 'index') return indexPage(operation, input, state, body, context, hops);
  if (state.stage === 'tracks') return trackPage(operation, input, state, body, context, hops);
  if (state.stage === 'metadata') return trackMetadata(operation, input, state, body, context, hops);
  const receipt = writeReceipt(body.data, session.userid);
  if (receipt.error) return receipt;
  if (receipt.listId && state.listId && receipt.listId !== state.listId) return conflict();
  switch (state.stage) {
    case 'create': {
      const { listId, row, totalVer } = receipt;
      if (listId && state.before.includes(listId)) return conflict();
      const creator = positiveId(row?.list_create_userid ?? row?.create_userid);
      if (creator && creator !== session.userid || (row?.type != null && number(row.type) !== 0) ||
          Number(row?.is_def) || Number(row?.source) === 2) return conflict();
      if (listId && !input.description && (row?.name == null || row.name === input.title) &&
          (row?.is_pri == null || number(row.is_pri) === Number(Boolean(input.privacy)))) {
        // The authenticated create receipt identifies the new playlist even
        // when the list index has not caught up yet. Keep private IDs local.
        const created = { ...row, listid: listId, type: 0, name: input.title, is_pri: input.privacy ? 1 : 0 };
        const createdPlaylist = playlist(created, playlistId(created, session), session, true);
        if (!createdPlaylist) return invalid();
        if (number(row?.code ?? body.data?.code) !== 1) return createdPlaylist;
        return { hostEffect: { type: 'source.continue', parameters: {} }, retryAfterMs: 800,
          continuation: { tag: state.tag, stage: 'index', page: 1, created: true, listId, createdPlaylist, createVer: totalVer } };
      }
      return advance(operation, input, { tag: state.tag, stage: 'index', page: 1, before: state.before, created: true, listId, createVer: totalVer }, context, hops);
    }
    case 'update':
    case 'delete': {
      return advance(operation, input, { tag: state.tag, stage: 'index', page: 1, listId: state.listId, created: state.created,
        updated: state.stage === 'update', deleted: state.stage === 'delete' }, context, hops);
    }
    case 'add': {
      const receiptVer = receipt.listVer ?? number(body.list_ver);
      const writeVer = receiptVer === undefined ? state.writeVer : Math.max(state.writeVer ?? 0, receiptVer);
      const confirmed = state.confirmed !== false &&
        confirmsCloudAddition(body.data, state.expected, state.listId, session.userid, state.writeVer ?? state.listVer, receiptVer);
      return metadataBatch(operation, input, { tag: state.tag, listId: state.listId, writeVer, confirmed, pending: state.pending }, context, hops);
    }
    case 'remove':
    case 'reorder': {
      const verification = { tag: state.tag, stage: 'tracks', page: 1, listId: state.listId, verifying: true, fileIds: state.fileIds };
      if (state.stage === 'reorder') {
        return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: verification, retryAfterMs: 650 };
      }
      return advance(operation, input, verification, context, hops);
    }
    default: return invalid();
  }
}
