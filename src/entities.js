// SPDX-License-Identifier: GPL-3.0-only
import { signedRequest } from './kugou-api.js';
import { artwork, catalogText, positiveId, toHostTrack } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const openApi = 'openapi.kugou.com';
const searchPaths = { album: 'album', artist: 'author', playlist: 'special' };
const invalid = () => ({ error: 'INVALID_RESPONSE' });

function integer(value) {
  if (value == null || value === '' || typeof value === 'boolean') return undefined;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : undefined;
}

function count(value) {
  const number = integer(value);
  return number <= 2147483647 ? number : undefined;
}

function credits(rows, fallback) {
  const result = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const author = row?.base || row;
    const name = catalogText(author?.author_name ?? author?.name);
    if (name) result.push({ name, artistId: positiveId(author.author_id ?? author.id) });
    if (result.length === 50) break;
  }
  if (!result.length && typeof fallback === 'string') {
    return fallback.split('、').map(name => catalogText(name)).filter(Boolean).slice(0, 50);
  }
  return result;
}

function album(row) {
  const albumId = positiveId(row?.album_id ?? row?.albumid);
  const title = catalogText(row?.album_name ?? row?.albumname);
  if (!albumId || !title) return null;
  const rawDate = row.publish_date ?? row.publish_time;
  const date = typeof rawDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(rawDate)
    ? Date.parse(rawDate + 'T00:00:00Z') : NaN;
  return {
    albumId, title, artists: credits(row.authors ?? row.singers, row.author_name ?? row.singer),
    artworkUrl: artwork(row.sizable_cover ?? row.img), description: catalogText(row.intro, 10000) || undefined,
    trackCount: count(row.songcount), publishedAtMs: date >= 0 ? date : undefined,
  };
}

function artist(row) {
  const artistId = positiveId(row?.author_id ?? row?.AuthorId);
  const name = catalogText(row?.author_name ?? row?.AuthorName);
  if (!artistId || !name) return null;
  return {
    artistId, name, artworkUrl: artwork(row.sizable_avatar ?? row.Avatar), description: catalogText(row.intro, 10000) || undefined,
    trackCount: count(row.song_count ?? row.AudioCount), albumCount: count(row.album_count ?? row.AlbumCount),
    musicVideoCount: count(row.mv_count ?? row.VideoCount),
  };
}

function playlist(row) {
  const title = catalogText(row?.specialname);
  if (!title || typeof row.gid !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(row.gid)) return null;
  return {
    playlistId: row.gid, title, creatorName: catalogText(row.nickname) || undefined,
    trackCount: count(row.song_count), playCount: integer(row.total_play_count), artworkUrl: artwork(row.img),
    description: catalogText(row.intro, 10000) || undefined,
  };
}

function track(row) {
  const base = row?.base ?? row;
  const audio = row?.audio_info;
  if (!base || !audio) return null;
  const albumId = positiveId(base.album_id);
  const release = row.album_info;
  return toHostTrack({
    ref: { hash: audio.hash, albumId, albumAudioId: positiveId(base.album_audio_id) },
    title: base.audio_name, artists: credits(row.authors, base.author_name),
    album: release && { title: release.album_name, albumId },
    artworkUrl: artwork(release?.cover ?? row.trans_param?.union_cover), durationMs: audio.timelength ?? audio.duration,
  });
}

function pageState(params) {
  const resume = params.$continuation;
  if (resume && (!resume.effect?.ok || !Number.isSafeInteger(resume.state?.offset))) return null;
  const offset = integer(resume?.state?.offset ?? params.cursor ?? params.offset ?? 0);
  const requested = integer(params.limit ?? 30);
  if (offset == null || !requested) return null;
  const size = Math.min(requested, 30);
  return { entity: true, size, start: offset - offset % size, skip: offset % size, page: Math.floor(offset / size) + 1 };
}

export function entitySearch(params, context) {
  const type = params.type;
  if (!Object.hasOwn(searchPaths, type)) return { error: 'UNSUPPORTED' };
  if (typeof params.query !== 'string') return invalid();
  const keyword = params.query.trim();
  if (!keyword) return { items: [], hasMore: false };
  const state = pageState(params);
  if (!state) return invalid();
  const options = type === 'album' ? { category: '1', sorttype: 0, searchsong: 0, clientver: 201 } : { albumhide: 0, nocollect: 0 };
  return {
    request: signedRequest(context, gateway + '/v1/search/' + searchPaths[type], {
      keyword, page: state.page, pagesize: state.size, platform: 'AndroidFilter', iscorrection: 1, ...options,
    }, { router: 'complexsearch.kugou.com' }),
    state: { ...state, type },
  };
}

function openRequest(context, state, path, tid, body) {
  return {
    request: signedRequest(context, gateway + path, {}, { body, router: openApi, headers: { 'kg-tid': tid } }),
    state,
  };
}

function begin(operation, params, context) {
  const isAlbum = operation.startsWith('album.');
  const id = positiveId(isAlbum ? params.albumId : params.artistId);
  if (!id) return { error: 'NOT_FOUND' };
  const wireId = Number.isSafeInteger(Number(id)) ? Number(id) : id;
  const state = { entity: true, id };
  if (operation === 'artist.get') return openRequest(context, state, '/kmr/v3/author', '36', { author_id: wireId });
  if (operation === 'album.get') {
    // Album metadata omits the track count. Read the album list's total first.
    return openRequest(context, state, '/v1/album_audio/lite', '255', { album_id: wireId, is_buy: '', page: 1, pagesize: 1 });
  }
  const pagination = pageState(params);
  if (!pagination) return invalid();
  const paging = { page: pagination.page, pagesize: pagination.size };
  const next = { ...state, ...pagination };
  if (isAlbum) return openRequest(context, next, '/v1/album_audio/lite', '255', { album_id: wireId, is_buy: '', ...paging });
  if (operation === 'artist.albums') {
    return openRequest(context, next, '/kmr/v1/author/albums', '36', { author_id: wireId, ...paging, sort: 1, category: 1, area_code: 'all' });
  }
  return {
    request: signedRequest(context, gateway + '/openapi/kmr/v2/audio_group/author', {
      author_id: wireId, area_code: 'all', sort: 1, ...paging, replace_api_version: 1,
      mvdata_need: 1, show_audio_honor: 1, show_audio_tag: 1, replace_need: 1,
    }, { headers: { 'kg-tid': '36' } }),
    state: next,
  };
}

export const entityOperations = Object.fromEntries([
  'album.get', 'album.tracks', 'artist.get', 'artist.tracks', 'artist.albums',
].map(operation => [operation, (params, context) => begin(operation, params, context)]));

function projectPage(body, operation, state) {
  const data = body.data;
  let rows, total, project;
  if (operation === 'catalog.search') {
    rows = data?.lists;
    total = count(data?.total);
    project = { album, artist, playlist }[state.type];
  } else if (operation === 'artist.albums') {
    rows = data;
    total = count(body.total);
    project = album;
  } else {
    rows = data?.songs;
    total = count(data?.total ?? body.total);
    project = track;
  }
  if (!Array.isArray(rows) || !project || total === undefined || rows.length > state.size) return invalid();
  const values = rows.slice(state.skip).map(project).filter(Boolean);
  const items = operation === 'catalog.search' ? values.map(item => ({ type: state.type, [state.type]: item })) : values;
  const end = state.start + rows.length;
  const hasMore = rows.length === state.size && end < total;
  if (hasMore && !items.length) {
    return { hostEffect: { type: 'source.continue', parameters: {} }, continuation: { offset: end } };
  }
  return hasMore ? { items, hasMore, nextCursor: String(end) } : { items, hasMore };
}

export function onEntityResponse(operation, response, state, context) {
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  if (response.status === 401 || response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return invalid(); }
  if (!body || body.status == null) return invalid();
  if (Number(body.error_code) === 20028) return { error: 'VERIFICATION_REQUIRED' };
  if (Number(body.status) !== 1 || Number(body.error_code || 0) !== 0) return { error: 'UNAVAILABLE' };
  if (operation === 'artist.get') {
    if (!body.data || Array.isArray(body.data) || typeof body.data !== 'object') return invalid();
    const result = artist(body.data);
    return result?.artistId === state.id ? result : { error: 'NOT_FOUND' };
  }
  if (operation === 'album.get') {
    if (state.trackCount === undefined) {
      const total = count(body.data?.total ?? body.total);
      if (total === undefined) return invalid();
      const id = Number.isSafeInteger(Number(state.id)) ? Number(state.id) : state.id;
      return openRequest(context, { ...state, trackCount: total }, '/kmr/v2/albums', '255', {
        data: [{ album_id: id }], is_buy: 0, fields: 'album_id,album_name,publish_date,sizable_cover,intro,authors,author_name',
      });
    }
    if (!Array.isArray(body.data)) return invalid();
    const result = album(body.data[0]);
    return result?.albumId === state.id ? { ...result, trackCount: state.trackCount } : { error: 'NOT_FOUND' };
  }
  return projectPage(body, operation, state);
}
