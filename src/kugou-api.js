// SPDX-License-Identifier: GPL-3.0-only
// KuGou Concept request formats follow KuGouMusicApi (MIT). See NOTICE.
import { artwork, cloudTrackEntry, trackArtwork, positiveId } from './tracks.js';
import { md5 } from '@noble/hashes/legacy.js';

const gateway = 'https://gateway.kugou.com';
const appId = 3116;
const clientVersion = 11440;
const androidSalt = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const webSalt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const trackerSalt = '185672dd44712f60bb1736df5a377e82';
const hashPattern = /^[a-f0-9]{32}$/i;
export const levels = { '128': 'standard', '320': 'exhigh', flac: 'lossless', high: 'hires' };
const formats = { mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4' };
const error = code => ({ error: code });

export function md5Hex(value) {
  // QuickJS has Uint8Array and URI encoding, but no browser TextEncoder.
  const bytes = [];
  for (const character of String(value)) {
    let point = character.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
    if (point < 0x80) bytes.push(point);
    else if (point < 0x800) bytes.push(0xc0 | point >> 6, 0x80 | point & 63);
    else if (point < 0x10000) bytes.push(0xe0 | point >> 12, 0x80 | point >> 6 & 63, 0x80 | point & 63);
    else bytes.push(0xf0 | point >> 18, 0x80 | point >> 12 & 63, 0x80 | point >> 6 & 63, 0x80 | point & 63);
  }
  return Array.from(md5(Uint8Array.from(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function midFor(context, session) {
  if (session?.mid) return String(session.mid);
  if (context.storage?.mid) return String(context.storage.mid);
  const deviceId = context.device?.installationId || context.secureRandomBase64 || '';
  return BigInt('0x' + md5Hex(deviceId)).toString();
}

export function signedRequest(context, url, params, options = {}) {
  const session = options.session;
  const mid = midFor(context, session);
  const dfid = session?.dfid || '-';
  const clienttime = Math.floor(Date.now() / 1000);
  const fields = options.defaults === false ? {} :
    { dfid, mid, uuid: '-', appid: appId, clientver: clientVersion, clienttime };
  if (options.defaults !== false && session?.userid && session.token) {
    fields.userid = session.userid;
    fields.token = session.token;
  }
  Object.assign(fields, params);
  const body = options.body === undefined ? undefined :
    typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  const entries = Object.entries(fields).map(([key, value]) =>
    [key, typeof value === 'object' ? JSON.stringify(value) : String(value)]);
  const web = options.mode === 'web';
  // The web client sorts complete "key=value" strings; Android sorts field names.
  const sorted = web ? entries.map(([k, v]) => k + '=' + v).sort() :
    Object.keys(fields).sort().map(k => k + '=' + (typeof fields[k] === 'object' ? JSON.stringify(fields[k]) : fields[k]));
  const salt = web ? webSalt : androidSalt;
  entries.push(['signature', md5Hex(salt + sorted.join('') + (body || '') + salt)]);
  const query = entries.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const headers = {
    'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
    Accept: 'application/json', mid, dfid, clienttime: String(fields.clienttime ?? clienttime),
    ...options.headers,
  };
  if (options.router) headers['x-router'] = options.router;
  if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const request = { url: url + '?' + query, method: body === undefined ? 'GET' : 'POST', headers };
  if (body !== undefined) request.body = body;
  return request;
}

export function searchRequest(context, query, page, pageSize) {
  return signedRequest(context, gateway + '/v2/search/song', {
    keyword: query, page, pagesize: pageSize, platform: 'AndroidFilter', iscorrection: 1,
    privilegefilter: 0, area_code: 1, dopicfull: 1, clientver: 201,
  }, { router: 'complexsearch.kugou.com' });
}

function artist(name, id) {
  const result = { name: String(name || '').trim() };
  const artistId = positiveId(id);
  if (artistId) result.artistId = artistId;
  return result;
}

function artistNames(value) {
  return typeof value === 'string' ? value.split('、').map(name => artist(name)).filter(it => it.name) : [];
}

function album(title, id) {
  const result = { title: typeof title === 'string' ? title : '' };
  const albumId = positiveId(id);
  if (albumId) result.albumId = albumId;
  return result;
}

function apiError(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error('INVALID_RESPONSE');
  if ([20017, 20018, 35005].includes(Number(body.error_code))) return error('AUTH_EXPIRED');
  if (Number(body.error_code) === 20028) return error('VERIFICATION_REQUIRED');
  if (body.status == null) return error('INVALID_RESPONSE');
  if (Number(body.status) !== 1 || Number(body.error_code || 0) !== 0) return error('UNAVAILABLE');
  return null;
}

export function searchResult(body) {
  const failed = apiError(body);
  if (failed) return failed;
  const data = body.data;
  if (!Array.isArray(data?.lists) || !Number.isSafeInteger(Number(data.total)) || Number(data.total) < 0) {
    return error('INVALID_RESPONSE');
  }
  const items = [];
  for (const [rowIndex, row] of data.lists.entries()) {
    if (!row || !hashPattern.test(row.FileHash) || typeof row.SongName !== 'string' || !row.SongName) continue;
    const ref = { hash: row.FileHash.toLowerCase(), albumId: positiveId(row.AlbumID), albumAudioId: positiveId(row.MixSongID) };
    const singers = Array.isArray(row.Singers) ? row.Singers.map(it => artist(it?.name, it?.id)).filter(it => it.name) : [];
    items.push({
      ref, rowIndex, title: row.SongName, artists: singers.length ? singers : artistNames(row.SingerName),
      album: album(row.AlbumName, row.AlbumID), durationMs: Math.max(0, Number(row.Duration) || 0) * 1000,
      artworkUrl: trackArtwork(row),
    });
  }
  return { items, total: Number(data.total), rawCount: data.lists.length };
}

export function recordingRequest(context, ids) {
  return signedRequest(context, gateway + '/kmr/v2/audio', {}, {
    router: 'openapi.kugou.com', headers: { 'KG-TID': '238' },
    body: { data: ids.map(entity_id => ({ entity_id })), fields: 'base,album_info,authors.base,audio_info' },
  });
}

export function trackRequest(context, ref) {
  const id = positiveId(ref.albumAudioId);
  return id ? recordingRequest(context, [id]) : assetRequest(context, ref);
}

export function assetRequest(context, ref) {
  return assetBatchRequest(context, [ref], true);
}

export function assetBatchRequest(context, refs, includeVariants) {
  const body = {
    appid: appId, clientver: clientVersion, area_code: 1, behavior: 'play', relate: includeVariants ? 1 : 0,
    support_verify: 1, need_hash_offset: 1, qualities: Object.keys(levels),
    resource: refs.map(ref => ({ type: 'audio', hash: ref.hash, album_id: ref.albumId || 0, album_audio_id: ref.albumAudioId || 0, page_id: 0 })),
  };
  return signedRequest(context, gateway + '/v2/get_res_privilege/lite', {}, { router: 'media.store.kugou.com', body });
}

export function recordingTrack(items, ref) {
  const recordingId = positiveId(ref.albumAudioId);
  if (!recordingId) return null;
  const matches = items.filter(it => positiveId(it?.base?.album_audio_id) === recordingId);
  if (matches.length !== 1 || Number(matches[0].__status) !== 1) return null;
  const item = matches[0];
  const base = item.base;
  const audio = item.audio_info;
  const baseHash = typeof audio?.hash === 'string' ? audio.hash.toLowerCase() : '';
  if (!hashPattern.test(baseHash) || /^0+$/.test(baseHash) || !base.songname) return null;
  // A saved cloud entry may name another encoding explicitly listed for this recording.
  if (ref.hash && (/^0+$/.test(ref.hash) || ![baseHash, audio.hash_320, audio.hash_flac, audio.hash_high, audio.hash_super]
    .some(hash => typeof hash === 'string' && hash.toLowerCase() === ref.hash))) return null;
  const baseAlbum = positiveId(base.album_id);
  const infoAlbum = positiveId(item.album_info?.album_id);
  const reportedAlbum = baseAlbum || infoAlbum;
  const requestedAlbum = positiveId(ref.albumId);
  if (baseAlbum && infoAlbum && baseAlbum !== infoAlbum) return null;
  // A missing catalog album can only inherit a saved release when the exact
  // recording and one of its listed file hashes have both been verified.
  if (requestedAlbum && (reportedAlbum ? requestedAlbum !== reportedAlbum : !ref.hash)) return null;
  const albumId = reportedAlbum || requestedAlbum;
  const artists = (Array.isArray(item.authors) ? item.authors : [])
    .map(it => artist(it?.base?.author_name, it?.base?.author_id)).filter(it => it.name);
  return {
    ref: { hash: baseHash, albumId, albumAudioId: recordingId },
    title: base.songname, artists: artists.length ? artists : artistNames(base.author_name),
    album: album(base.album_name || item.album_info?.album_name, albumId),
    durationMs: Math.max(0, Number(audio.timelength) || 0), artworkUrl: trackArtwork(item),
  };
}

function resolvedTrack(body, ref) {
  const failed = apiError(body);
  if (failed) return failed;
  if (!Array.isArray(body.data)) return error('INVALID_RESPONSE');
  if (positiveId(ref.albumAudioId)) {
    const detail = recordingTrack(body.data, ref);
    if (detail) return detail;
    if (!positiveId(ref.albumId) || /^0+$/.test(ref.hash)) return error('NOT_FOUND');
    const current = recordingTrack(body.data, { albumId: ref.albumId, albumAudioId: ref.albumAudioId });
    const row = body.data.find(item => positiveId(item?.base?.album_audio_id) === ref.albumAudioId);
    return current?.durationMs > 0 && current.artists.length && positiveId(row?.base?.album_id) === ref.albumId &&
      positiveId(row.album_info?.album_id) === ref.albumId ? current : error('NOT_FOUND');
  }
  const item = body.data.find(it => String(it?.hash).toLowerCase() === ref.hash);
  if (!item) return error('NOT_FOUND');
  const variants = Array.isArray(item.relate_goods) ? item.relate_goods : [];
  const recording = [item, ...variants].find(it => it?.type === 'audio' && String(it.hash).toLowerCase() === ref.hash);
  if (!recording || !recording.name) return error('NOT_FOUND');
  const prefix = (recording.singername || '') + ' - ';
  return {
    ref, title: recording.name.startsWith(prefix) ? recording.name.slice(prefix.length) : recording.name,
    artists: artistNames(recording.singername), album: album(item.albumname, item.album_id),
    durationMs: Math.max(0, Number(recording.info?.duration) || 0),
    artworkUrl: artwork(item.info?.image, recording.info?.image),
  };
}

export function trackResult(body, ref) {
  const track = resolvedTrack(body, ref);
  return track.error ? track : { ...track, ref };
}

export function cloudTrackResource(body, ref) {
  const track = resolvedTrack(body, ref);
  if (track.error) return track;
  if (!track.title || positiveId(ref.albumId) && track.album.albumId && ref.albumId !== track.album.albumId) return error('NOT_FOUND');
  return cloudTrackEntry(track.ref, track);
}

export function playbackRequest(context, ref, quality, session) {
  const userid = session?.userid || '0';
  const mid = midFor(context, session);
  const hash = ref.hash.toLowerCase();
  const body = {
    area_code: '1', behavior: 'play', qualities: [quality],
    resource: { album_audio_id: ref.albumAudioId || 0, hash, id: 0, page_id: 1, type: 'audio' },
    userid, token: session?.token || '',
    tracker_param: {
      pid: '411', pidversion: '3001', all_m: 1, need_xcdn: 1,
      key: md5Hex(hash + trackerSalt + appId + mid + userid),
      // Ask the tracker for its actual TLS CDN and for the full recording only.
      ssl: 1, is_free_part: 0, viptoken: session?.vip_token || '',
    },
  };
  if (session?.vip_type != null) body.vip = session.vip_type;
  return signedRequest(context, gateway + '/v6/priv_url', {}, { router: 'tracker.kugou.com', session, body });
}

function sameRecording(item, ref) {
  const id = positiveId(item?.album_audio_id);
  const albumId = positiveId(item?.album_id);
  return (!positiveId(ref.albumAudioId) || id === ref.albumAudioId) &&
    (!positiveId(ref.albumId) || !albumId || albumId === ref.albumId);
}

export function playbackRecording(body, ref) {
  if (!positiveId(ref.albumAudioId) || !positiveId(ref.albumId) || /^0+$/.test(ref.hash) ||
      !Array.isArray(body?.data) || body.data.length !== 1) return ref;
  const row = body.data[0];
  const hash = typeof row?.hash === 'string' ? row.hash.toLowerCase() : '';
  if (hash === ref.hash || !hashPattern.test(hash) || /^0+$/.test(hash) ||
      row.type !== 'audio' || String(row.quality) !== '128' || positiveId(row.album_audio_id) !== ref.albumAudioId ||
      positiveId(row.album_id) !== ref.albumId || positiveId(row.recommend_album_id) !== ref.albumId ||
      !Array.isArray(row.relate_goods)) return ref;
  const base = row.relate_goods.find(item => item?.type === 'audio' && String(item.quality) === '128' &&
    positiveId(item.album_audio_id) === ref.albumAudioId && String(item.hash).toLowerCase() === hash &&
    sameRecording(item, ref) && Number(item.info?.filesize) > 0 && Number(item.info.filesize) === Number(row.info?.filesize));
  return base ? { ...ref, hash } : ref;
}

export function recordingAssets(body, ref) {
  const failed = apiError(body);
  if (failed) return failed;
  if (!Array.isArray(body.data)) return error('INVALID_RESPONSE');
  const row = body.data.find(item => item?.type === 'audio' && sameRecording(item, ref) &&
    String(item.hash).toLowerCase() === ref.hash);
  if (!row) return error('NOT_FOUND');
  const assets = [];
  function add(quality, hash, ext, size) {
    if (typeof hash !== 'string' || !hashPattern.test(hash) || /^0+$/.test(hash) || !Object.hasOwn(formats, ext)) return;
    if ((quality === 'flac' || quality === 'high') !== (ext === 'flac')) return;
    const digest = hash.toLowerCase();
    if (!assets.some(asset => asset.hash === digest && asset.ext === ext)) {
      assets.push({ quality, hash: digest, ext, size: Number(size) || 0 });
    }
  }
  const variants = [row, ...(Array.isArray(row.relate_goods) ? row.relate_goods : [])];
  // A duplicated file belongs to its lowest confirmed tier.
  for (const quality of Object.keys(levels)) {
    for (const item of variants) {
      if (item?.type !== 'audio' || String(item.quality) !== quality || !sameRecording(item, ref)) continue;
      add(quality, item.hash, String(item.info?.extname || '').toLowerCase(), item.info?.filesize);
      if (quality === '128' || quality === '320') {
        const prefix = 'ogg_' + quality;
        add(quality, item.trans_param?.[prefix + '_hash'], 'ogg', item.trans_param?.[prefix + '_filesize']);
      }
    }
  }
  return assets;
}

function confirmedStream(assets, hash, ext, size, urls, requireSize = false) {
  if (typeof hash !== 'string') return null;
  const length = Number(size);
  if (size != null && (!Number.isSafeInteger(length) || length <= 0)) return null;
  const asset = assets.find(item => item.hash === hash.toLowerCase() && item.ext === ext &&
    (requireSize ? item.size > 0 && length === item.size : size == null || !item.size || length === item.size));
  if (!asset || !Array.isArray(urls)) return null;
  const uri = urls.find(candidate => typeof candidate === 'string' &&
    /^https:\/\/webfs(?:\.[a-z0-9-]+)?\.kugou\.com\/[^\s\\#]+$/i.test(candidate) &&
    !/\/(?:trial|preview|part)\//i.test(candidate.split('?')[0]) &&
    candidate.split('?')[0].toLowerCase().endsWith('.' + ext));
  if (!uri) return null;
  const stream = { uri, mimeType: formats[ext], quality: levels[asset.quality], contentId: asset.hash, cachePolicy: 'NO_STORE' };
  if (length > 0) stream.contentLength = length;
  return stream;
}

export function playbackResult(body, state) {
  const failed = apiError(body);
  if (failed) return failed;
  if (!Array.isArray(body.data)) return error('INVALID_RESPONSE');
  let loginRequired = false;
  let standard;
  for (const item of body.data) {
    if (!item || !sameRecording(item, state.ref)) continue;
    for (const asset of [item, ...(Array.isArray(item.relate_goods) ? item.relate_goods : [])]) {
      if (!asset || !sameRecording(asset, state.ref)) continue;
      const info = asset.info;
      const paidPreview = Number(asset.status) === 0 && Number(asset.pay_type) > 0 &&
        Number(asset.privilege) > 0 && (info?.tracker_type === 'part' || Number(asset.fail_process) === 12);
      const protectedOnly = Number(asset.status) === 1 && Number(asset.privilege) === 8 &&
        Number(info?.tracker_status) === 1 && info.tracker_type === 'full' && !info.tracker_url?.length &&
        Array.isArray(info.en_tracker_url) && info.en_tracker_url.length > 0;
      if (String(asset.quality) === '128' && (paidPreview || protectedOnly) &&
          state.assets.some(file => file.quality === '128' && file.hash === String(asset.hash).toLowerCase())) {
        loginRequired = true;
      }
      if (Number(asset.status) !== 1 ||
          Number(info?.tracker_status) !== 1 || info.tracker_type !== 'full') continue;
      const stream = confirmedStream(state.assets, asset.hash, String(info.extname).toLowerCase(), info.filesize, info.tracker_url);
      if (!stream || stream.quality !== levels[asset.quality]) continue;
      if (asset === item || String(asset.quality) === state.quality) return stream;
      if (stream.quality === 'standard') standard = stream;
    }
  }
  if (standard && loginRequired) return standard;
  return error(loginRequired ? 'AUTH_REQUIRED' : 'UNAVAILABLE');
}

export function beginAuthorizedPlayback(context, ref, quality, session, assets, owner) {
  if (!session?.userid || !session.token) return error('AUTH_REQUIRED');
  if (!Object.prototype.hasOwnProperty.call(levels, quality)) return error('UNSUPPORTED');
  const mid = midFor(context, session);
  return {
    request: signedRequest(context, gateway + '/v1/user_verify', { module_id: 51 }, {
      router: 'trackercdngz.kugou.com', session: { ...session, mid },
    }),
    state: { stage: 'playback-verify', ref, quality, assets, mid, owner },
  };
}

function authGrant(value) {
  return typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
}

function authorizedStream(body, { assets, ref, quality }) {
  const failed = body.fail_process;
  if (body.album_audio_id != null && positiveId(ref.albumAudioId) && positiveId(body.album_audio_id) !== ref.albumAudioId ||
      positiveId(body.album_id) && positiveId(ref.albumId) && String(body.album_id) !== ref.albumId) {
    return error('UNAVAILABLE');
  }
  const trialFlags = [body.is_free_part, body.isFreePart, body.is_trial];
  const preview = body.tracker_type === 'part' || trialFlags.some(flag => [true, 1, '1'].includes(flag)) ||
    (Array.isArray(failed) ? failed : [failed]).some(code => code === 12 || code === '12');
  if (quality === '128' && ([0, '0'].includes(body.priv_status) || preview)) {
    return { error: 'UNAVAILABLE', reason: 'PLAYBACK_RESTRICTED' };
  }
  if (body.priv_status !== undefined && ![1, '1'].includes(body.priv_status) ||
      failed !== undefined && (Array.isArray(failed) ? failed.length : ![0, '0'].includes(failed)) ||
      body.tracker_type !== undefined && body.tracker_type !== 'full' ||
      trialFlags.some(flag => flag !== undefined && ![false, 0, '0'].includes(flag))) {
    return error('UNAVAILABLE');
  }
  const urls = [...(Array.isArray(body.url) ? body.url : []), ...(Array.isArray(body.backupUrl) ? body.backupUrl : [])]
    .filter(url => typeof url === 'string' && url.split('?')[0].includes('/full/'));
  const stream = confirmedStream(assets, body.hash, String(body.extName || '').toLowerCase(), body.fileSize, urls,
    body.priv_status === undefined);
  return stream ? { result: stream } : error('UNAVAILABLE');
}

export function resumeAuthorizedPlayback(context, state, body, session) {
  if (!session?.userid || !session.token) return error('AUTH_EXPIRED');
  const failure = apiError(body);
  if (failure) return failure;
  if (state.stage === 'playback-tracker') return authorizedStream(body, state);
  const grant = body.data?.auth;
  if (!authGrant(grant)) return error('UNAVAILABLE');
  const authSession = { ...session, mid: state.mid };
  const { ref, quality } = state;
  if (state.stage === 'playback-verify') {
    return {
      request: signedRequest(context, gateway + '/v1/authorization', {
        authorization: grant, module_id: 51, hash: ref.hash,
        album_audio_id: ref.albumAudioId || 0, clientver: 11561,
      }, { session: authSession, router: 'trackercdngz.kugou.com' }),
      state: { ...state, stage: 'playback-authorize' },
    };
  }
  if (state.stage !== 'playback-authorize') return error('INVALID_RESPONSE');
  const openTime = body.data.open_time;
  if (openTime == null || !/^\d{1,16}$/.test(String(openTime))) return error('UNAVAILABLE');
  const fields = {
    hash: ref.hash, album_audio_id: ref.albumAudioId || 0, album_id: ref.albumId || 0,
    auth: grant, open_time: openTime, quality, behavior: 'play', ssl: 1, IsFreePart: 0,
    area_code: 1, module: '', module_id: 51, need_m: 0, ptype: 0, need_ogg: 1, mtype: 0,
    ssa_flag: 'is_fromtrack', version: 11430, clientver: 11561, cmd: 26, pid: 411,
    pidversion: 3001, cdnBackup: 1, page_id: 967177915, ppage_id: '356753938,823673182,967485191',
    key: md5Hex(ref.hash + trackerSalt + appId + state.mid + session.userid),
  };
  return {
    request: signedRequest(context, gateway + '/tracker/v5/url', fields, { session: authSession }),
    state: { ...state, stage: 'playback-tracker' },
  };
}
