// SPDX-License-Identifier: GPL-3.0-only
// KuGou Concept discovery cards, playlist recommendations, and new releases.
import { kugouAccount } from './auth.js';
import { md5Hex, midFor, signedRequest } from './kugou-api.js';
import { artwork, trackArtwork, catalogText, positiveId, toHostTrack } from './tracks.js';

const gateway = 'https://gateway.kugou.com';
const categories = [
  { id: 'playlists', title: '推荐歌单' }, { id: 'styles', title: '曲风盲盒' },
  { id: 'songs', title: '新歌速递' }, { id: 'albums', title: '新碟上架' },
];
export { categories as feedCategories };
const regions = { chn: '华语新碟', eur: '欧美新碟', jpn: '日语新碟', kor: '韩语新碟' };
const error = code => ({ error: code });

// KuGou's everyday_song_recommend supplies this cover for its daily mix.
export function dailyRecommendationEntry(cover = 'https://imge.kugou.com/commendpic/20241029/20241029174253926715.jpg') {
  return { id: 'daily-entry', title: '', layout: 'hero', items: [], cards: [
    { id: 'everyday', title: '每日推荐', artworkUrl: cover, target: { kind: 'route', route: 'everyday', parameters: {} } },
  ] };
}

function asTrack(row) {
  if (!row) return null;
  const album = row.album_info || {};
  const audio = row.audio_info || row;
  const albumId = positiveId(album.album_id || row.album_id);
  const artists = (Array.isArray(row.authors) ? row.authors : []).map(author => ({
    name: author?.author_name, artistId: positiveId(author?.author_id),
  })).filter(author => typeof author.name === 'string' && author.name.trim());
  const track = toHostTrack({
    // A recommendation can retain the member's original posting hash even
    // after KuGou remasters the recording. audio_info matches the catalog.
    ref: { hash: audio.hash || row.hash, albumId, albumAudioId: positiveId(row.album_audio_id || row.mixsongid) },
    title: row.songname || [row.ori_audio_name, row.suffix_audio_name].filter(Boolean).join(' '),
    artists: artists.length ? artists : String(row.author_name || '').split('、'),
    album: { title: album.album_name || row.album_name, albumId },
    artworkUrl: trackArtwork(row),
    durationMs: Number(audio.timelength || audio.timelength_128),
  });
  return track && { type: 'track', track };
}

function asPlaylist(row) {
  const playlistId = row?.global_collection_id;
  const title = catalogText(row?.specialname);
  if (!title || typeof playlistId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(playlistId)) return null;
  const playlist = { playlistId, title, artworkUrl: artwork(row.imgurl, row.flexible_cover),
    creatorName: catalogText(row.nickname) || undefined };
  if (Number.isSafeInteger(row.play_count) && row.play_count >= 0) playlist.playCount = row.play_count;
  return { type: 'playlist', playlist };
}

function asAlbum(row) {
  const albumId = positiveId(row?.albumid);
  const title = catalogText(row?.albumname);
  if (!albumId || !title) return null;
  const name = catalogText(row.singername);
  return { type: 'album', album: {
    albumId, title, artworkUrl: artwork(row.imgurl), artists: name ? [{ name, artistId: positiveId(row.singerid) }] : [],
    trackCount: Number.isSafeInteger(row.songcount) && row.songcount >= 0 ? row.songcount : undefined,
  } };
}

function section(key, title, layout, rows, convert, limit = 100) {
  const items = [], seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const item = convert(row);
    if (!item) continue;
    const key = item[item.type][item.type + 'Id'];
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    if (items.length >= limit) break;
  }
  return items.length ? { id: key, title, layout, items } : null;
}

function request(context, state) {
  let frame;
  if (state.kind === 'home-card' || state.kind === 'styles') {
    const session = kugouAccount(context);
    const tagged = state.kind === 'styles';
    const path = tagged ? 'tag_card_recommend' : 'single_card_recommend';
    const params = { clientver: 11621, platform: 'android', area_code: 1, ver: 'v2', module_id: 1,
      token: session?.token || '', userid: session?.userid || 0 };
    if (!tagged) Object.assign(params, { card_id: session ? 3001 : 3101, pagesize: state.size });
    frame = signedRequest(context, gateway + '/youth/v1/song/' + path, params, {
      session, body: { source_mixsong: '', tagid: '', u_info: '' },
    });
  } else if (state.kind === 'playlists') {
    const time = Math.floor(Date.now() / 1000);
    const key = md5Hex('3116LnT6xpN3khm36zse0QzvmgTZ3waWdRSA11440' + time);
    frame = signedRequest(context, gateway + '/v2/special_recommend', { clienttime: time }, {
      router: 'specialrec.service.kugou.com', body: {
        appid: 3116, clientver: 11440, clienttime: time, mid: midFor(context), platform: 'android', userid: 0, key,
        module_id: 1, page: state.page, pagesize: state.size, req_multi: 1, retrun_min: 5, return_special_falg: 1,
        special_recommend: { categoryid: 0, sort: 1, ugc: 1, is_selected: 0, withrecommend: 1, area_code: 1,
          withtag: 0, withsong: 0 },
      },
    });
  } else if (state.kind === 'songs') {
    frame = signedRequest(context, gateway + '/musicadservice/container/v1/newsong_publish', {}, {
      body: { rank_id: 21608, userid: 0, page: state.page, pagesize: state.size, tags: [] },
    });
  } else if (state.kind === 'albums') {
    // The release showcase delivers a complete set of sections grouped by region.
    frame = signedRequest(context, gateway + '/musicadservice/v1/mobile_newalbum_sp', {}, {
      body: { apiver: 20, token: '', page: 1, pagesize: state.size, withpriv: 1 },
    });
  } else return error('UNSUPPORTED');
  frame.errorResponse = true;
  return { request: frame, state };
}

function home(params, context) {
  const size = Math.min(12, Math.max(1, Number(params.limit) || 12));
  if (!Number.isInteger(size)) return error('INVALID_RESPONSE');
  return request(context, { kind: 'home-card', page: 1, size, home: true });
}

function discover(params, context) {
  const kind = params.categoryId || categories[0].id;
  if (!categories.some(category => category.id === kind)) return error('UNSUPPORTED');
  let page = 1, size = Math.min(30, Math.max(1, Number(params.limit) || 20));
  if (params.cursor != null) {
    const cursor = /^(playlists|songs)\/(\d{1,2})\/([1-9]\d{0,5})$/.exec(params.cursor);
    if (!cursor || cursor[1] !== kind || Number(cursor[2]) < 1 || Number(cursor[2]) > 30) return error('INVALID_RESPONSE');
    size = Number(cursor[2]);
    page = Number(cursor[3]);
  }
  if (!Number.isInteger(size)) return error('INVALID_RESPONSE');
  return request(context, { kind, page, size });
}

export const feedOperations = { 'feed.home': home, 'feed.discover': discover };

function parseResponse(response) {
  if (response.error) return error(response.error === 'RESPONSE_TOO_LARGE' ? 'INVALID_RESPONSE' : response.error);
  if (!(response.status >= 200 && response.status < 300)) return error('NETWORK');
  let body;
  try { body = JSON.parse(response.body); } catch { return error('INVALID_RESPONSE'); }
  if (!body || typeof body !== 'object' || body.status == null) return error('INVALID_RESPONSE');
  if (Number(body.status) !== 1 || Number(body.error_code || 0) !== 0) return error('UNAVAILABLE');
  return body;
}

function discoverPage(body, state) {
  const { data } = body;
  const sections = [];
  let more = false;
  switch (state.kind) {
    case 'playlists':
      if (!Array.isArray(data?.special_list)) return error('INVALID_RESPONSE');
      // Page one has an editorial prefix in addition to the requested page size.
      sections.push(section('playlists', '推荐歌单', 'playlists', data.special_list, asPlaylist));
      more = Number(data.has_next) === 1;
      break;
    case 'songs':
      if (!Array.isArray(data)) return error('INVALID_RESPONSE');
      sections.push(section('songs', '新歌速递', 'tracks', data, asTrack));
      more = state.page * state.size < Number(body.total);
      break;
    case 'styles': {
      if (!Array.isArray(data?.tag_list)) return error('INVALID_RESPONSE');
      const seen = new Set();
      for (const tag of data.tag_list) {
        const tagId = positiveId(tag?.label_id);
        const title = catalogText(tag?.label_name);
        if (!tagId || !title || seen.has(tagId)) continue;
        seen.add(tagId);
        sections.push(section('style/' + tagId, title, 'tracks', tag.song_list, asTrack, state.size));
        if (seen.size === 30) break;
      }
      break;
    }
    case 'albums':
      if (!Object.keys(regions).some(key => Array.isArray(data?.[key]))) return error('INVALID_RESPONSE');
      for (const [key, title] of Object.entries(regions)) {
        sections.push(section('albums/' + key, title, 'albums', data[key], asAlbum, state.size));
      }
      break;
  }
  const result = { categories, sections: sections.filter(Boolean), hasMore: false };
  if (more && result.sections.length) {
    result.hasMore = true;
    result.nextCursor = state.kind + '/' + state.size + '/' + (state.page + 1);
  }
  return result;
}

export function onFeedResponse(operation, response, state, context) {
  const body = parseResponse(response);
  if (operation === 'feed.discover') return body.error ? body : discoverPage(body, state);
  if (operation !== 'feed.home' || !state.home) return error('INVALID_RESPONSE');
  if (state.kind === 'home-card') {
    const data = body.data;
    const tracks = section('concept-songs', catalogText(data?.card_info?.card_title) || '推荐歌曲',
      'tracks', data?.song_list, asTrack, state.size);
    return request(context, { ...state, kind: 'playlists', tracks });
  }
  const playlists = state.kind === 'playlists' ? section('playlist-picks', '推荐歌单', 'playlists',
    body.data?.special_list, asPlaylist, state.size) : state.playlists;
  if (!state.tracks && state.kind === 'playlists') {
    // A fresh account may have no personal feed. Use the public new-song chart.
    return request(context, { ...state, kind: 'songs', playlists });
  }
  const tracks = state.tracks || section('new-songs', '新歌速递', 'tracks', body.data, asTrack, state.size);
  const sections = [playlists, tracks].filter(Boolean);
  return sections.length ? { sections: [dailyRecommendationEntry(), ...sections], hasMore: false } : body.error ? body : error('UNAVAILABLE');
}
