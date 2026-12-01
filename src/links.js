// SPDX-License-Identifier: GPL-3.0-only
import { signedRequest, recordingRequest } from './kugou-api.js';
import { catalogText, decodeTrackId, encodeTrackId, positiveId } from './tracks.js';

const www = 'www.kugou.com';
const pc = 'pc.service.kugou.com';
const activity = 'activity.kugou.com';
const webAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const gid = /^collection_\d+(?:_\d+){3}$/;
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function target(type, id) {
  return id ? { contentRef: { providerId: 'kugou', type, contentId: id } } : null;
}

function fields(text) {
  const values = Object.create(null);
  for (const pair of text.split('&')) {
    const i = pair.indexOf('=');
    if (i < 1) continue;
    try {
      const key = decodeURIComponent(pair.slice(0, i));
      const value = decodeURIComponent(pair.slice(i + 1));
      if (Object.hasOwn(values, key) && values[key] !== value) return null;
      values[key] = value;
    } catch { return null; }
  }
  return values;
}

function webPage(path, action, id) {
  // Only fetch reconstructed, canonical public URLs. Sharing parameters (and
  // any account data in an incoming URL) are never forwarded to the site.
  return { request: { url: 'https://' + www + path, method: 'GET', headers: { 'User-Agent': webAgent, Accept: 'text/html' } },
    state: { publicAction: action, id } };
}

export function resolveKugouLink(params, context) {
  const url = params?.url;
  if (typeof url !== 'string' || url.length > 8192 || /[\s\\\u0000-\u001f\u007f]/.test(url)) return null;
  const match = /^https?:\/\/([a-z0-9.-]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(url);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const path = match[2] || '/';
  if (host === activity && path === '/share/v-a00a45b0/index.html') {
    const id = fields(match[3] || '')?.global_specialid;
    return gid.test(id) ? target('playlist', id) : null;
  }
  if (host !== www && host !== pc) return null;
  if (host === www) {
    if (path === '/song/' || path === '/yy/song/') {
      const p = fields(match[4] || '');
      if (!p || !/^[0-9a-f]{32}$/i.test(p.hash || '')) return null;
      const hash = p.hash.toLowerCase();
      if ([p.album_id, p.album_audio_id].some(id => id !== undefined && !/^\d{1,20}$/.test(id))) return null;
      return target('track', encodeTrackId({ hash, albumId: p.album_id, albumAudioId: p.album_audio_id }));
    }
    const song = /^\/(mixsong|song(?:-36)?)\/([0-9a-z]{2,20})\.html$/.exec(path);
    if (song) return webPage('/' + song[1] + '/' + song[2] + '.html', 'songPage', song[2]);
  }
  const prefix = host === pc ? /^\/yueku\/v[89]\// : /^\/yy\//;
  if (!prefix.test(path)) return null;
  const tail = path.replace(prefix, '');
  const entity = /^(singer\/home|album\/single)\/([1-9]\d{0,19})(?:-[a-z0-9]+){0,4}\.html$/.exec(tail);
  if (entity) return target(entity[1] === 'singer/home' ? 'artist' : 'album', entity[2]);
  const special = /^special\/single\/(collection_\d+(?:_\d+){3}|[1-9]\d{0,19})(?:-[0-9]+){0,4}\.html$/.exec(tail);
  if (!special) return null;
  return gid.test(special[1]) ? target('playlist', special[1]) :
    webPage('/yy/special/single/' + special[1] + '.html', 'playlistPage', special[1]);
}

function share(resource) {
  const kind = String(resource?.kind || '').toLowerCase();
  const id = resource?.id;
  if (kind === 'song') {
    const ref = decodeTrackId(id);
    if (!ref) return null;
    // These are the official web player's fragment inputs in playbyAudio.js.
    return 'https://' + www + '/song/#hash=' + ref.hash + '&album_id=' + ref.albumId + '&album_audio_id=' + ref.albumAudioId;
  }
  if (kind === 'album' && positiveId(id)) return 'https://' + pc + '/yueku/v9/album/single/' + id + '-91.html';
  if (kind === 'playlist' && gid.test(id)) return 'https://' + www + '/yy/special/single/' + id + '.html';
  return null;
}

export function publicFeature(params, context) {
  if (params.feature === 'social' && params.action === 'shareLink') return { result: share(params.parameters?.resource) };
  if (params.feature !== 'discovery') return { error: 'UNSUPPORTED' };
  let request;
  if (params.action === 'searchSuggestions') {
    const query = catalogText(params.parameters?.query, 256);
    if (!query) return { result: { items: [] } };
    request = signedRequest(context, 'https://gateway.kugou.com/v2/getSearchTip',
      { keyword: query, AlbumTipCount: 4, CorrectTipCount: 5, MVTipCount: 0, MusicTipCount: 10, radiotip: 0 },
      { router: 'searchtip.kugou.com' });
  } else if (params.action === 'searchHot') {
    request = signedRequest(context, 'https://gateway.kugou.com/api/v3/search/hot_tab',
      { navid: 1, plat: 2 }, { router: 'msearch.kugou.com' });
  } else return { error: 'UNSUPPORTED' };
  return { request, state: { publicAction: params.action } };
}

function suggestions(data) {
  if (!Array.isArray(data)) return invalid();
  const result = new Map();
  const types = { '': 'track', '歌曲': 'track', '歌手': 'artist', '专辑': 'album', '歌单': 'playlist' };
  for (const group of data) {
    if (!group || !Object.hasOwn(types, group.LableName) || !Array.isArray(group.RecordDatas)) continue;
    const type = types[group.LableName];
    for (const hint of group.RecordDatas) {
      const name = catalogText(hint?.HintInfo, 256);
      if (!name || Number(hint.IsRadio) === 1) continue;
      // Tip rows identify a search phrase, not a catalog resource. The host
      // submits that phrase and its tab when the user taps the suggestion.
      result.set(type + ':' + name, { type, id: name, name });
      if (result.size === 30) break;
    }
    if (result.size === 30) break;
  }
  return { result: { items: [...result.values()] } };
}

function encodedRecording(value) {
  if (typeof value !== 'string' || !/^[0-9a-z]{1,12}[0-9a-f]{2}$/.test(value)) return undefined;
  const id = parseInt(value.slice(0, -2), 36);
  return Number.isSafeInteger(id) ? positiveId(id) : undefined;
}

export function onPublicResponse(operation, response, state, context) {
  const action = state.publicAction;
  const isLink = ['songPage', 'playlistPage', 'songIdentity'].includes(action);
  if (operation !== (isLink ? 'links.resolve' : 'feature.invoke')) return invalid();
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 404 && isLink) return null;
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let data;
  if (action === 'songPage' || action === 'playlistPage') {
    // Read only the site's serialized metadata, without evaluating HTML or JS.
    const match = action === 'songPage' ? /\bvar\s+dataFromSmarty\s*=\s*(\[[^\r\n]*?\])\s*[,;]/.exec(response.body) :
      /\bvar\s+specialInfo\s*=\s*(\{[^\r\n]*\})\s*;/.exec(response.body);
    if (!match) return null;
    try { data = JSON.parse(match[1]); } catch { return invalid(); }
    if (action === 'playlistPage') return String(data?.id) === state.id && gid.test(data.global_collection_id)
      ? target('playlist', data.global_collection_id) : null;
    const song = data?.[0];
    if (!song || !/^[0-9a-f]{32}$/i.test(song.hash)) return null;
    const ref = { hash: song.hash.toLowerCase(), albumId: positiveId(song.album_id), albumAudioId: positiveId(song.mixsongid) };
    if (ref.albumAudioId) return target('track', encodeTrackId(ref));
    const recording = encodedRecording(song.encode_album_audio_id);
    if (!recording) return target('track', encodeTrackId(ref));
    // Legacy song and song-36 slugs identify an audio, not an album recording.
    // Confirm the page's encoded recording against the catalog file and album.
    return { request: recordingRequest(context, [recording]), state: { publicAction: 'songIdentity', ref, recording } };
  }
  try { data = JSON.parse(response.body); } catch { return invalid(); }
  if (Number(data?.status) !== 1 || Number(data.error_code ?? data.errcode ?? 0) !== 0) return { error: 'UNAVAILABLE' };
  if (action === 'songIdentity') {
    const row = Array.isArray(data.data) && data.data.find(r => positiveId(r?.base?.album_audio_id) === state.recording);
    const album = positiveId(row?.base?.album_id);
    const matches = Number(row?.__status) === 1 && String(row?.audio_info?.hash).toLowerCase() === state.ref.hash &&
      (!state.ref.albumId || album === state.ref.albumId);
    const ref = matches ? { ...state.ref, albumAudioId: state.recording } : state.ref;
    return target('track', encodeTrackId(ref));
  }
  if (action === 'searchSuggestions') return suggestions(data.data);
  if (action !== 'searchHot' || !Array.isArray(data.data?.list)) return invalid();
  const words = new Map();
  for (const group of data.data.list) {
    for (const row of Array.isArray(group?.keywords) ? group.keywords : []) {
      const name = catalogText(row?.keyword, 256);
      if (name && !words.has(name)) words.set(name, { searchWord: name, content: catalogText(row.reason, 1000) || name });
      if (words.size === 100) break;
    }
    if (words.size === 100) break;
  }
  return { result: { data: [...words.values()] } };
}
