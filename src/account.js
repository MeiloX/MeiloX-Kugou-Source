// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount } from './auth.js';
import { signedRequest } from './kugou-api.js';
import { playlist, playlistId } from './library.js';
import { positiveId } from './tracks.js';

const invalid = () => ({ error: 'INVALID_RESPONSE' });
const gateway = 'https://gateway.kugou.com';
const router = 'cloudlist.service.kugou.com';

export function accountPlaylists(params, context) {
  const p = params.parameters || {};
  const target = positiveId(p.userId);
  if (!target) return { error: 'NOT_FOUND' };
  const offset = p.offset ?? 0, limit = p.limit ?? 100;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalid();
  const session = kugouAccount(context);
  const self = session?.userid === target;
  const state = { accountPlaylists: true, self, target, offset, limit, skip: self ? offset % limit : 0 };
  if (self) {
    return { request: signedRequest(context, gateway + '/v8/get_all_list', { plat: 1 }, { router, session,
      body: { userid: Number(target), token: session.token, total_ver: 0, type: 2, page: Math.floor(offset / limit) + 1, pagesize: limit } }), state };
  }
  // Query the public library anonymously, including when this device has a
  // different active account. Private lists and account-scoped IDs stay local.
  return { request: signedRequest(context, gateway + '/cloudlist.service/v1/get_other_offset_list', { plat: 1, userid: 0, token: '' }, {
    body: { ret_empty_list: 0, t_userid: Number.isSafeInteger(Number(target)) ? Number(target) : target,
      change_default_name: 1, offset, pagesize: limit, type: 2, support_per: 1, support_theme: 1, support_pub: 1, support_set: 1 },
  }), state };
}

export function onAccountPlaylists(response, state, context) {
  const session = kugouAccount(context);
  if (state.self && session?.userid !== state.target) return { error: 'AUTH_EXPIRED' };
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 401) return { error: state.self ? 'AUTH_EXPIRED' : 'PERMISSION_DENIED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return invalid(); }
  if (state.self && [20017, 35005].includes(Number(body?.error_code))) return { error: 'AUTH_EXPIRED' };
  if (Number(body?.status) !== 1 || Number(body?.error_code ?? 0) !== 0) return { error: 'UNAVAILABLE' };
  const data = body.data;
  if (!Array.isArray(data?.info)) return invalid();
  if (data.userid != null && String(data.userid) !== state.target) return invalid();
  const playlists = [];
  for (const row of data.info.slice(state.skip, state.skip + state.limit)) {
    if (!row || Number(row.source) === 2 || Number(row.is_del) === 1 || !['0', '1'].includes(String(row.type))) continue;
    if (!state.self && Number(row.is_pri) === 1) continue;
    const owner = state.self ? session : null;
    const id = playlistId(row, owner);
    const value = playlist(row, id, owner, state.self);
    if (!value) continue;
    const creatorId = positiveId(row.list_create_userid) || (Number(row.type) === 0 ? state.target : undefined);
    playlists.push({ id, name: value.title, coverUrl: value.artworkUrl, trackCount: value.trackCount,
      creatorId, creatorName: value.creatorName });
  }
  let nextOffset = state.offset + Math.max(0, data.info.length - state.skip);
  let hasMore = data.info.length === state.limit;
  if (data.has_more != null) hasMore = data.has_more === true || Number(data.has_more) === 1;
  if (!state.self && data.next_offset != null) nextOffset = Number(data.next_offset);
  if (hasMore && (!Number.isSafeInteger(nextOffset) || nextOffset <= state.offset || nextOffset > 2147483647)) return invalid();
  return { result: { playlists, hasMore, nextOffset: hasMore ? nextOffset : undefined } };
}
