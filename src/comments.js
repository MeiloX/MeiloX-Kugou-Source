// SPDX-License-Identifier: GPL-3.0-only
import { assetBatchRequest, signedRequest } from './kugou-api.js';
import { artwork, catalogText, decodeTrackId, positiveId } from './tracks.js';

const service = 'https://gateway.kugou.com';
const codes = {
  track: 'fc4be23b4e972707f36b8a828a93ba8a',
  album: '94f1792ced1df89aa68a7939eaf2efca',
  playlist: 'ca53b96fe5a1d9c22d71c8f522ef7c4f',
};
const orders = { recommended: '/v1/cmtlist', hot: '/r/v1/rank/topliked', time: '/r/v1/rank/newest' };
const gid = /^collection_\d{1,20}(?:_\d{1,20}){3}$/;
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function nonnegative(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= 2147483647 ? n : 0;
}

function read(context, state) {
  const { type, resource, pool, thread, sort, page, size } = state;
  const prefix = type === 'track' ? '/mcomment' : '/m.comment.service';
  const params = { code: codes[type], p: page, pagesize: size, need_show_image: 0, show_classify: 0, show_hotword_list: 0 };
  if (type === 'track') Object.assign(params, { ver: 6, mixsongid: resource, extdata: '0' });
  else params.childrenid = resource;
  if (thread) Object.assign(params, { tid: thread, childrenid: pool });
  else if (type === 'playlist' && sort === 'recommended') Object.assign(params, { content_type: 0, tag: 5 });
  const path = thread ? '/v1/hot_replylist' : orders[sort];
  return { request: signedRequest(context, service + prefix + path, params, { body: '' }), state };
}

export function beginComments(params, context) {
  if (params.feature !== 'social' || !['comments', 'floorComments'].includes(params.action)) return undefined;
  const p = params.parameters || {};
  const type = p.contentType;
  const id = p.contentId;
  if (!Object.hasOwn(codes, type) || typeof id !== 'string') return { error: 'UNSUPPORTED' };
  const ref = type === 'track' ? decodeTrackId(id) : null;
  if (type === 'track' && !ref || type === 'album' && !positiveId(id) || type === 'playlist' && !gid.test(id)) {
    return { error: 'UNSUPPORTED' };
  }
  const floor = params.action === 'floorComments';
  const page = floor ? (p.time == null || p.time === -1 ? 1 : p.time) : (p.pageNo ?? 1);
  const size = Math.min(100, (floor ? p.limit : p.pageSize) ?? 20);
  const sort = p.sortType ?? 'recommended';
  if (!Number.isSafeInteger(page) || page < 1 || page > 2147483647 || !Number.isSafeInteger(size) || size < 1 ||
      !Object.hasOwn(orders, sort)) return invalid();
  const state = { commentAction: params.action, id, type, page, size, sort };
  if (floor) {
    // A recording can share a comment pool with other releases. Keep the
    // returned pool and parent together, bound to the host resource.
    const parts = typeof p.parentCommentId === 'string' ? p.parentCommentId.split('|') : [];
    if (parts.length !== 3 || parts[0] !== id || !positiveId(parts[2]) ||
        (type === 'track' ? !positiveId(parts[1]) : parts[1] !== id)) return invalid();
    state.pool = parts[1];
    state.thread = parts[2];
  }
  if (ref && !positiveId(ref.albumAudioId)) {
    return { request: assetBatchRequest(context, [ref], false), state: { ...state, commentAction: 'recording', ref } };
  }
  state.resource = ref ? ref.albumAudioId : id;
  return read(context, state);
}

function parseRow(row, state, pool) {
  if (!row || String(row.special_child_id) !== pool || row.code !== codes[state.type] ||
      Number(row.is_hidden_cmt) === 1 || state.thread && String(row.tid) !== state.thread) return null;
  const id = positiveId(row.id);
  const userId = positiveId(row.user_id);
  const nickname = catalogText(row.user_name, 2048);
  if (!id || !userId || !nickname || nickname.includes('\0')) return null;
  const date = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.addtime) ? row.addtime : '';
  const time = nonnegative(row.addtimestamp) * 1000 || Date.parse(date.replace(' ', 'T') + '+08:00');
  return {
    commentId: [state.id, pool, id].join('|'),
    user: { id: userId, nickname, avatarUrl: artwork(row.user_pic) },
    content: catalogText(row.content, 20000).replace(/\u0000/g, ''),
    time: Number.isFinite(time) && time > 0 ? time : 0, timeStr: date,
    likedCount: nonnegative(row.like?.likenum ?? row.like?.count), replyCount: nonnegative(row.reply_num),
  };
}

export function onCommentsResponse(response, state, context) {
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let data;
  try { data = JSON.parse(response.body); } catch { return invalid(); }
  if (Number(data?.status) !== 1 || Number(data.err_code ?? data.error_code ?? 0) !== 0) return { error: 'UNAVAILABLE' };
  if (state.commentAction === 'recording') {
    const ref = state.ref;
    const asset = Array.isArray(data.data) && data.data.find(row => row?.type === 'audio' &&
      String(row.hash).toLowerCase() === ref.hash && (ref.albumId === '0' || String(row.album_id) === ref.albumId));
    const resource = positiveId(asset?.album_audio_id);
    if (!resource) return { error: 'NOT_FOUND' };
    return read(context, { ...state, commentAction: state.thread ? 'floorComments' : 'comments', resource });
  }
  const floor = state.commentAction === 'floorComments';
  if (!floor && state.commentAction !== 'comments') return invalid();
  const pool = String(data.childrenid ?? '');
  if ((state.type === 'track' ? !positiveId(pool) : pool !== state.id) ||
      floor && (pool !== state.pool || String(data.tid) !== state.thread) || Number(data.current_page) !== state.page) return invalid();
  const count = floor ? data.comments_num : data.count;
  if (count == null || !Number.isSafeInteger(Number(count)) || Number(count) < 0 ||
      data.list != null && !Array.isArray(data.list)) return invalid();
  const rows = data.list ?? [];
  const comments = [];
  const seen = new Set();
  for (const row of rows) {
    const item = parseRow(row, state, pool);
    if (item && !seen.has(item.commentId)) {
      comments.push(item);
      seen.add(item.commentId);
      if (comments.length === state.size) break;
    }
  }
  const totalCount = Math.min(2147483647, Number(count));
  const lastPage = nonnegative(data.maxPage) || Math.ceil(totalCount / state.size);
  const hasMore = rows.length > 0 && state.page < lastPage;
  const result = { comments, totalCount, hasMore };
  if (floor) result.time = hasMore ? state.page + 1 : 0;
  else if (hasMore) result.cursor = String(state.page + 1);
  return { result };
}
