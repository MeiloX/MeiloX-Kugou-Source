// SPDX-License-Identifier: GPL-3.0-only
import { kugouAccount } from './auth.js';
import { feedCategories, feedOperations, onFeedResponse } from './feeds.js';
import { signedRequest } from './kugou-api.js';
import { artwork, catalogText, positiveId, toHostTrack, trackArtwork } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const charts = { id: 'charts', title: '排行榜' };
const daily = { id: 'daily', title: '每日推荐' };
const invalid = () => ({ error: 'INVALID_RESPONSE' });

export function withDiscoveryCategories(page) {
  if (!Array.isArray(page?.categories)) return page;
  const existing = new Set(page.categories.map(item => item.id));
  return { ...page, categories: [...page.categories, ...[daily, charts].filter(category => !existing.has(category.id))] };
}

// Use the same category IDs as feed.discover so each search tile opens its own feed.
function categories() {
  return [...feedCategories, daily, charts];
}

function pageArgs(params) {
  const limit = Number(params.limit ?? 30), offset = Number(params.cursor ?? params.offset ?? 0);
  return Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(offset) && offset >= 0
    ? { limit: Math.min(limit, 50), offset } : null;
}

function rankSongs(context, state) {
  const { offset, limit } = state;
  return { request: signedRequest(context, gateway + '/openapi/kmr/v2/rank/audio', {},
    { headers: { 'kg-tid': '369' }, body: { show_portrait_mv: 0, show_type_total: 1, filter_original_remarks: 1,
      area_code: 1, pagesize: limit, rank_cid: 0, type: 1, page: Math.floor(offset / limit) + 1, rank_id: Number(state.id) } }), state };
}

export function beginDiscovery(operation, params, context) {
  if (operation === 'playlist.get' || operation === 'playlist.tracks') {
    const raw = params.playlistId;
    if (typeof raw !== 'string' || !raw.startsWith('rank:')) return undefined;
    const match = /^rank:([1-9]\d{0,9})$/.exec(raw);
    if (!match) return { error: 'NOT_FOUND' };
    const id = match[1];
    if (operation === 'playlist.get') return { request: signedRequest(context, gateway + '/ocean/v6/rank/info',
      { rank_cid: 0, rankid: id, with_album_img: 1, zone: '' }), state: { discoveryAction: 'rankInfo', id } };
    const args = pageArgs(params);
    if (!args) return invalid();
    const resume = params.$continuation;
    if (resume) {
      if (!resume.effect?.ok || resume.state?.id !== id || !Number.isSafeInteger(resume.state.offset) || resume.state.offset <= args.offset) return invalid();
      args.offset = resume.state.offset;
    }
    return rankSongs(context, { ...args, id, discoveryAction: 'rankTracks' });
  }
  const feature = operation === 'feature.invoke' && params.feature === 'discovery';
  const feed = operation === 'feed.discover';
  if (!feature && !feed) return undefined;
  if (feature && params.action === 'searchCategories') return { result: categories() };
  if (feature && params.action === 'searchDiscovery') {
    const r = feedOperations['feed.discover']({ categoryId: 'playlists', limit: 12 }, context);
    return { ...r, state: { ...r.state, discoveryAction: 'searchDiscovery' } };
  }
  if (feature && params.action === 'dailySongs' || feed && [daily.id, daily.title].includes(params.categoryId)) {
    return { request: signedRequest(context, gateway + '/everyday_song_recommend', { platform: 'android' },
      { session: kugouAccount(context), router: 'everydayrec.service.kugou.com', body: '' }), state: { discoveryAction: 'daily' } };
  }
  if (feature && params.action === 'topLists' || feed && [charts.id, charts.title].includes(params.categoryId)) {
    const args = pageArgs(params);
    if (!args) return invalid();
    return { request: signedRequest(context, gateway + '/ocean/v6/rank/list', { plat: 2, withsong: 0, parentid: 0 }),
      state: { ...args, discoveryAction: 'charts' } };
  }
  return undefined;
}

function song(row) {
  if (!row) return null;
  const audio = row.audio_info;
  const albumId = positiveId(row.album_id);
  const credits = row.authors || row.singerinfo;
  const artists = Array.isArray(credits) ? credits.map(author => ({
    artistId: positiveId(author?.author_id ?? author?.id), name: author?.author_name || author?.name,
  })).filter(artist => artist.name) : [];
  return toHostTrack({
    ref: { hash: audio?.hash_128 || audio?.hash || row.hash, albumId, albumAudioId: positiveId(row.album_audio_id ?? row.mixsongid) },
    title: row.songname || row.ori_audio_name,
    artists: artists.length ? artists : String(row.author_name || '').split('、'),
    album: { albumId, title: row.album_info?.album_name || row.album_name || '' },
    durationMs: audio?.duration_128 ?? Number(row.time_length) * 1000,
    artworkUrl: artwork(row.sizable_cover) || trackArtwork(row),
  });
}

function rank(row) {
  const id = positiveId(row?.rankid), title = catalogText(row?.rankname);
  if (!id || id.length > 10 || !title) return null;
  return { playlistId: 'rank:' + id, title, creatorName: '酷狗音乐', description: catalogText(row.intro, 10000) || undefined,
    artworkUrl: artwork(row.imgurl, row.img_9, row.album_img_9, row.bannerurl) };
}

function dailyPage(data, operation) {
  if (!Array.isArray(data?.song_list)) return invalid();
  const rows = new Map();
  for (const row of data.song_list) {
    const track = song(row);
    if (track && !rows.has(track.trackId)) rows.set(track.trackId, { track, reason: catalogText(row.rec_copy_write) });
  }
  if (!rows.size && data.song_list.length) return invalid();
  const values = [...rows.values()];
  if (operation === 'feature.invoke') {
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(data.creation_date);
    const updated = date ? Date.parse(date[1] + '-' + date[2] + '-' + date[3] + 'T00:00:00+08:00') : NaN;
    return { result: { title: daily.title, tracks: values.map(row => row.track), creatorName: '酷狗音乐',
      description: catalogText(data.sub_title) || undefined, updatedAtMs: Number.isFinite(updated) ? updated : undefined,
      recommendations: values.filter(row => row.reason).map(row => ({ trackId: row.track.trackId, reason: row.reason })) } };
  }
  return { categories: categories(), hasMore: false, sections: [
    { id: 'daily-entry', title: '', layout: 'hero', items: [], cards: [
      { id: 'everyday', title: daily.title, artworkUrl: artwork(data.cover_img_url) || values[0]?.track.artworkUrl,
        target: { kind: 'route', route: 'everyday', parameters: {} } },
    ] },
    { id: 'daily-tracks', title: daily.title, layout: 'tracks', items: values.slice(0, 100).map(({ track }) => ({ type: 'track', track })) },
  ] };
}

export function onDiscoveryResponse(operation, response, state, context) {
  const action = state.discoveryAction;
  if (action === 'searchDiscovery') {
    const page = withDiscoveryCategories(onFeedResponse('feed.discover', response, state, context));
    if (!page?.sections) return page;
    return { result: { categories: page.categories, recommendations: page.sections.flatMap(section => section.items)
      .filter(item => item.type === 'playlist').map(({ playlist }) => ({ id: playlist.playlistId, name: playlist.title,
        artworkUrl: playlist.artworkUrl, creatorNickname: playlist.creatorName })) } };
  }
  if (response.error) return { error: response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error };
  if (response.status === 404) return { error: 'NOT_FOUND' };
  if (response.status === 401) return { error: 'AUTH_EXPIRED' };
  if (!(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return invalid(); }
  if (Number(body?.status) !== 1 || Number(body.error_code ?? body.errcode ?? 0) !== 0) return { error: 'UNAVAILABLE' };
  const data = body.data;
  if (action === 'daily') return dailyPage(data, operation);
  if (action === 'charts') {
    if (!Array.isArray(data?.info)) return invalid();
    const lists = [...new Map(data.info.map(rank).filter(Boolean).map(p => [p.playlistId, p])).values()];
    if (operation === 'feature.invoke') return { result: { list: lists.map(p => ({
      id: p.playlistId, name: p.title, coverImgUrl: p.artworkUrl, description: p.description,
    })) } };
    const items = lists.slice(state.offset, state.offset + state.limit).map(playlist => ({ type: 'playlist', playlist }));
    const end = state.offset + items.length;
    return { categories: categories(), hasMore: end < lists.length, nextCursor: end < lists.length ? String(end) : undefined,
      sections: [{ id: charts.id, title: charts.title, layout: 'playlists', items }] };
  }
  if (action === 'rankInfo') {
    const playlist = rank(data);
    if (!playlist || playlist.playlistId !== 'rank:' + state.id) return { error: 'NOT_FOUND' };
    return rankSongs(context, { discoveryAction: 'rankCount', id: state.id, playlist, offset: 0, limit: 1 });
  }
  if (!['rankCount', 'rankTracks'].includes(action) || !Array.isArray(data?.songlist)) return invalid();
  const total = Number(data.total);
  if (!Number.isSafeInteger(total) || total < 0 || total > 2147483647) return invalid();
  if (action === 'rankCount') return { ...state.playlist, trackCount: total };
  const skip = state.offset % state.limit;
  const items = data.songlist.slice(skip).map(song).filter(Boolean);
  const next = state.offset - skip + data.songlist.length;
  const hasMore = next > state.offset && next < total;
  if (!items.length && hasMore) return { hostEffect: { type: 'source.continue', parameters: {} },
    continuation: { id: state.id, offset: next } };
  return { items, hasMore, nextCursor: hasMore ? String(next) : undefined };
}
