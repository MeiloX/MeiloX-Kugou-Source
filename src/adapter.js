// SPDX-License-Identifier: GPL-3.0-only
import { beginKugouAuth, kugouAccount, resumeKugouAuth } from './auth.js';
import { searchRequest, searchResult, trackRequest, trackResult, playbackRequest, playbackResult,
  beginAuthorizedPlayback, resumeAuthorizedPlayback } from './kugou-api.js';
import { libraryOperations, onLibraryResponse } from './library.js';
import { lyricsRequest, lyricsResponse } from './lyrics.js';
import { decodeTrackId, toHostTrack } from './tracks.js';

const wireQuality = new Map([['standard', '128'], ['exhigh', '320'], ['lossless', 'flac']]);
const hostQuality = new Map(Array.from(wireQuality, ([host, wire]) => [wire, host]));
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function search(params, context) {
  if (params.type && params.type !== 'track') return { error: 'UNSUPPORTED' };
  if (typeof params.query !== 'string') return invalid();
  const query = params.query.trim();
  if (!query) return { items: [], hasMore: false };
  const resume = params.$continuation;
  if (resume && (!resume.effect?.ok || !Number.isSafeInteger(resume.state?.offset))) return invalid();
  const offset = resume?.state?.offset ?? (params.cursor == null ? (params.offset ?? 0) : Number(params.cursor));
  const requested = params.limit ?? 30;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(requested) || requested < 1) return invalid();
  // KuGou paginates by page number. A raw offset cursor keeps later pages
  // aligned even if a row has no playable file hash or the host changes limit.
  const size = Math.min(requested, 30);
  const page = Math.floor(offset / size) + 1;
  return {
    request: searchRequest(context, query, page, size),
    state: { start: (page - 1) * size, skip: offset % size, size }
  };
}

function searchPage(data, state) {
  const result = searchResult(data);
  if (result.error) return result;
  const items = result.items.filter(row => row.rowIndex >= state.skip).map(toHostTrack)
    .filter(Boolean).map(track => ({ type: 'track', track }));
  const end = state.start + result.rawCount;
  const hasMore = result.rawCount === state.size && end < result.total;
  if (hasMore && !items.length) {
    return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: { offset: end } };
  }
  return hasMore ? { items, hasMore, nextCursor: String(end) } : { items, hasMore };
}

function trackOperation(operation, params, context) {
  const ref = decodeTrackId(params.trackId);
  if (!ref) return { error: 'NOT_FOUND' };
  if (operation === 'lyrics.get') return lyricsRequest(ref, context);
  if (operation === 'playback.resolve') {
    const quality = wireQuality.get(params.quality || 'standard');
    if (!quality) return { error: 'UNAVAILABLE' };
    const session = kugouAccount(context);
    if (session) return beginAuthorizedPlayback(context, ref, quality, session);
    return { request: playbackRequest(context, ref, quality), state: { quality } };
  }
  return { request: trackRequest(context, ref), state: { ref } };
}

function onResponse(operation, response, state, context) {
  if (operation === 'account.get' || operation === 'feature.invoke') {
    return resumeKugouAuth(operation, response, state, context) || invalid();
  }
  if (Object.hasOwn(libraryOperations, operation)) return onLibraryResponse(operation, response, state, context);
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 401) return { error: 'AUTH_EXPIRED' };
  if (response.status === 403) return { error: 'UNAVAILABLE' };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let data;
  try { data = JSON.parse(response.body); } catch { return invalid(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid();
  switch (operation) {
    case 'catalog.search':
      return searchPage(data, state);
    case 'catalog.track':
    case 'playback.qualities': {
      const track = trackResult(data, state.ref);
      if (track.error) return operation === 'catalog.track' && track.error === 'NOT_FOUND' ? null : track;
      if (operation === 'playback.qualities') return track.qualities.map(quality => hostQuality.get(quality)).filter(Boolean);
      return toHostTrack(track);
    }
    case 'playback.resolve':
      return state.stage ? resumeAuthorizedPlayback(context, state, data, kugouAccount(context)) : playbackResult(data, state.quality);
    case 'lyrics.get': return lyricsResponse(data, state, context);
    default: return { error: 'UNSUPPORTED' };
  }
}

const operations = { ...libraryOperations, 'catalog.search': search, onResponse };
for (const name of ['catalog.track', 'playback.resolve', 'playback.qualities', 'lyrics.get']) {
  operations[name] = (params, context) => trackOperation(name, params, context);
}
for (const name of ['account.get', 'feature.invoke']) {
  operations[name] = (params, context) => beginKugouAuth(name, params, context) || { error: 'UNSUPPORTED' };
}
globalThis.sourcePlugin = Object.freeze(operations);
