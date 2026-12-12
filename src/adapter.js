// SPDX-License-Identifier: GPL-3.0-only
import { beginComments, onCommentsResponse } from './comments.js';
import { accountPlaylists, onAccountPlaylists } from './account.js';
import { beginKugouAuth, kugouAccount, resumeKugouAuth, sessionTag } from './auth.js';
import { beginQrLogin, onQrLoginResponse } from './qr-login.js';
import { searchRequest, searchResult, trackRequest, trackResult, playbackRequest, playbackResult,
  levels, assetRequest, assetBatchRequest, recordingRequest, recordingAssets, playbackRecording, beginAuthorizedPlayback, resumeAuthorizedPlayback } from './kugou-api.js';
import { entityOperations, entitySearch, onEntityResponse } from './entities.js';
import { beginDiscovery, onDiscoveryResponse, withDiscoveryCategories } from './discovery.js';
import { feedOperations, onFeedResponse } from './feeds.js';
import { playlistEditOperations, onPlaylistEditResponse } from './playlist-edits.js';
import { collectionOperations, onCollectionResponse } from './collections.js';
import { resolveKugouLink, publicFeature, onPublicResponse } from './links.js';
import { likeOperations, onLikeResponse } from './likes.js';
import { libraryOperations, onLibraryResponse } from './library.js';
import { lyricsRequest, lyricsResponse } from './lyrics.js';
import { decodeTrackId, encodeTrackId, toHostTrack } from './tracks.js';

const wireQuality = new Map(Object.entries(levels).map(([wire, host]) => [host, wire]));
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function search(params, context) {
  if (params.type && params.type !== 'track') return entitySearch(params, context);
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

function trackBatch(params, context) {
  if (!Array.isArray(params.trackIds) || params.trackIds.length > 30) return invalid();
  const refs = [...new Set(params.trackIds)].map(decodeTrackId);
  if (refs.some(ref => !ref)) return invalid();
  if (!refs.length) return [];
  const recordings = refs.filter(ref => ref.albumAudioId !== '0');
  if (recordings.length) {
    return { request: recordingRequest(context, [...new Set(recordings.map(ref => ref.albumAudioId))]),
      state: { stage: 'recordings', refs } };
  }
  return { request: assetBatchRequest(context, refs, false), state: { stage: 'files', refs } };
}

function trackBatchResult(body, state, context) {
  const byFile = state.stage === 'files';
  const items = state.items || [];
  const missingIds = state.refs.filter(ref => ref.albumAudioId === '0');
  for (const ref of byFile ? missingIds : state.refs.filter(ref => ref.albumAudioId !== '0')) {
    const detail = trackResult(body, ref);
    if (detail.error === 'NOT_FOUND') continue;
    if (detail.error) return detail;
    const track = toHostTrack(detail);
    if (track) items.push(track);
  }
  if (!byFile && missingIds.length) {
    return { request: assetBatchRequest(context, missingIds, false), state: { ...state, stage: 'files', items } };
  }
  const byId = new Map(items.map(track => [track.trackId, track]));
  return state.refs.map(ref => byId.get(encodeTrackId(ref))).filter(Boolean);
}

function trackOperation(operation, params, context) {
  const ref = decodeTrackId(params.trackId);
  if (!ref) return { error: 'NOT_FOUND' };
  if (operation === 'lyrics.get') return lyricsRequest(ref, context);
  if (operation === 'playback.resolve') {
    const quality = wireQuality.get(params.quality || 'standard');
    if (!quality) return { error: 'UNAVAILABLE' };
    return { request: assetRequest(context, ref), state: { stage: 'assets', ref, quality, owner: sessionTag(context) } };
  }
  if (operation === 'playback.qualities') return { request: assetRequest(context, ref), state: { ref } };
  return { request: trackRequest(context, ref), state: { ref } };
}

function onResponse(operation, response, state, context) {
  if (operation === 'playback.resolve' && state.owner !== sessionTag(context)) return { error: 'CANCELLED' };
  if (operation === 'feature.invoke' && state?.qrLogin) return onQrLoginResponse(response, state, context);
  if (state?.commentAction) return onCommentsResponse(response, state, context);
  if (state?.accountPlaylists) return onAccountPlaylists(response, state, context);
  if (state?.discoveryAction) return onDiscoveryResponse(operation, response, state, context);
  if (state?.publicAction) return onPublicResponse(operation, response, state, context);
  if (operation === 'account.get' || operation === 'feature.invoke') {
    return resumeKugouAuth(operation, response, state, context) || invalid();
  }
  if (Object.hasOwn(playlistEditOperations, operation)) return onPlaylistEditResponse(operation, response, state, context);
  if (Object.hasOwn(collectionOperations, operation)) return onCollectionResponse(operation, response, state, context);
  if (Object.hasOwn(likeOperations, operation)) return onLikeResponse(operation, response, state, context);
  if (state?.entity) return onEntityResponse(operation, response, state, context);
  if (Object.hasOwn(feedOperations, operation)) {
    const page = onFeedResponse(operation, response, state, context);
    return operation === 'feed.discover' ? withDiscoveryCategories(page) : page;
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
    case 'catalog.tracks': return trackBatchResult(data, state, context);
    case 'catalog.track': {
      const track = trackResult(data, state.ref);
      return track.error === 'NOT_FOUND' ? null : track.error ? track : toHostTrack(track);
    }
    case 'playback.qualities': {
      const assets = recordingAssets(data, playbackRecording(data, state.ref));
      return assets.error ? assets : [...new Set(assets.map(asset => levels[asset.quality]))];
    }
    case 'playback.resolve': {
      if (state.stage === 'guest') return playbackResult(data, state);
      if (state.stage !== 'assets') return resumeAuthorizedPlayback(context, state, data, kugouAccount(context));
      const { quality } = state;
      const ref = playbackRecording(data, state.ref);
      const assets = recordingAssets(data, ref);
      if (assets.error) return assets;
      if (!assets.some(asset => asset.quality === quality)) return { error: 'UNAVAILABLE' };
      const session = kugouAccount(context);
      if (session) return beginAuthorizedPlayback(context, ref, quality, session, assets, state.owner);
      return { request: playbackRequest(context, ref, quality), state: { ...state, ref, assets, stage: 'guest' } };
    }
    case 'lyrics.get': return lyricsResponse(data, state, context);
    default: return { error: 'UNSUPPORTED' };
  }
}

const operations = { ...entityOperations, ...feedOperations, ...collectionOperations, ...playlistEditOperations, ...likeOperations, ...libraryOperations, 'links.resolve': resolveKugouLink, 'catalog.search': search, 'catalog.tracks': trackBatch, onResponse };
for (const name of ['catalog.track', 'playback.resolve', 'playback.qualities', 'lyrics.get']) {
  operations[name] = (params, context) => trackOperation(name, params, context);
}
operations['account.get'] = (params, context) => beginKugouAuth('account.get', params, context);
operations['feature.invoke'] = (params, context) => {
  if (params.feature === 'login') return beginQrLogin(params, context) ?? beginKugouAuth('feature.invoke', params, context);
  if (params.feature === 'account' && params.action === 'accountPlaylists') return accountPlaylists(params, context);
  if (params.feature === 'social') return beginComments(params, context) ?? publicFeature(params, context);
  if (params.feature === 'discovery') return publicFeature(params, context);
  return beginKugouAuth('feature.invoke', params, context) || { error: 'UNSUPPORTED' };
};
for (const name of ['feature.invoke', 'feed.discover', 'playlist.get', 'playlist.tracks']) {
  const fallback = operations[name];
  operations[name] = (params, context) => beginDiscovery(name, params, context) ?? fallback(params, context);
}
globalThis.sourcePlugin = Object.freeze(operations);
