// SPDX-License-Identifier: GPL-3.0-only
// KuGou Concept request formats follow KuGouMusicApi (MIT). See NOTICE.
import { md5 } from '@noble/hashes/legacy.js';

const gateway = 'https://gateway.kugou.com';
const appId = 3116;
const clientVersion = 11440;
const androidSalt = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const webSalt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const trackerSalt = '185672dd44712f60bb1736df5a377e82';
const hashPattern = /^[a-f0-9]{32}$/i;
const levels = { '128': 'standard', '320': 'exhigh', flac: 'lossless' };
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

function midFor(context, session) {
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

function positiveId(value) {
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : '';
}

function artwork(value) {
  return typeof value === 'string' &&
    /^https?:\/\/(?:imge|imgecdn|img[1-9]?|singerimg)\.kugou\.com\/[^\s\\#]+$/i.test(value)
    ? value.replace(/^http:/i, 'https:').replace(/\{size\}/g, '400') : '';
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

function qualities(normal, high, lossless) {
  return [['128', normal], ['320', high], ['flac', lossless]]
    .filter(([, hash]) => hashPattern.test(hash || '')).map(([quality]) => quality);
}

function apiError(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.status == null) return error('INVALID_RESPONSE');
  if (Number(body.error_code) === 35005) return error('AUTH_EXPIRED');
  if (Number(body.error_code) === 20028) return error('VERIFICATION_REQUIRED');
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
      artworkUrl: artwork(row.Image) || artwork(row.AlbumImage), qualities: qualities(row.FileHash, row.HQFileHash, row.SQFileHash),
    });
  }
  return { items, total: Number(data.total), rawCount: data.lists.length };
}

export function trackRequest(context, ref) {
  const recording = positiveId(ref.albumAudioId);
  if (recording) {
    return signedRequest(context, gateway + '/kmr/v2/audio', {}, {
      router: 'openapi.kugou.com', headers: { 'KG-TID': '238' },
      body: { data: [{ entity_id: recording }], fields: 'base,album_info,authors.base,audio_info' },
    });
  }
  // Some older playlist entries only identify a file by its hash.
  const body = {
    appid: appId, clientver: clientVersion, area_code: 1, behavior: 'play', relate: 1,
    support_verify: 1, need_hash_offset: 1, qualities: Object.keys(levels),
    resource: [{ type: 'audio', hash: ref.hash, album_id: ref.albumId || 0, page_id: 0 }],
  };
  return signedRequest(context, gateway + '/v2/get_res_privilege/lite', {}, { router: 'media.store.kugou.com', body });
}

export function trackResult(body, ref) {
  const failed = apiError(body);
  if (failed) return failed;
  if (!Array.isArray(body.data)) return error('INVALID_RESPONSE');
  if (positiveId(ref.albumAudioId)) {
    const item = body.data.find(it => String(it?.base?.album_audio_id) === ref.albumAudioId);
    if (!item || Number(item.__status) !== 1) return error('NOT_FOUND');
    const base = item.base;
    const audio = item.audio_info;
    if (!audio || String(audio.hash).toLowerCase() !== ref.hash || !base.songname) return error('NOT_FOUND');
    const artists = (Array.isArray(item.authors) ? item.authors : [])
      .map(it => artist(it?.base?.author_name, it?.base?.author_id)).filter(it => it.name);
    return {
      ref, title: base.songname, artists: artists.length ? artists : artistNames(base.author_name),
      album: album(base.album_name || item.album_info?.album_name, base.album_id),
      durationMs: Math.max(0, Number(audio.timelength) || 0),
      artworkUrl: artwork(item.album_info?.cover) || artwork(item.authors?.[0]?.base?.avatar),
      qualities: qualities(audio.hash, audio.hash_320, audio.hash_flac),
    };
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
    artworkUrl: artwork(item.info?.image) || artwork(recording.info?.image),
    qualities: Object.keys(levels).filter(level => [recording, ...variants].some(it => it?.quality === level && hashPattern.test(it.hash))),
  };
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

export function playbackResult(body, quality) {
  const failed = apiError(body);
  if (failed) return failed;
  if (!Array.isArray(body.data)) return error('INVALID_RESPONSE');
  for (const item of body.data) {
    for (const asset of [item, ...(Array.isArray(item?.relate_goods) ? item.relate_goods : [])]) {
      const info = asset?.info;
      if (String(asset?.quality) !== quality || Number(asset.status) !== 1 || !info ||
          Number(info.tracker_status) !== 1 || info.tracker_type !== 'full') continue;
      const ext = String(info.extname).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(formats, ext) || !Array.isArray(info.tracker_url)) continue;
      // en_tracker_url and climax_info carry encrypted assets and previews.
      // Both seed flags can be present on an ordinary, playable MP3.
      const uri = info.tracker_url.find(candidate => typeof candidate === 'string' &&
        /^https:\/\/webfs(?:\.[a-z0-9-]+)?\.kugou\.com\/[^\s\\#]+$/i.test(candidate) &&
        candidate.split('?')[0].toLowerCase().endsWith('.' + ext));
      if (!uri) continue;
      const stream = { uri, mimeType: formats[ext], quality: levels[quality], cachePolicy: 'NO_STORE' };
      if (Number.isSafeInteger(info.filesize) && info.filesize > 0) stream.contentLength = info.filesize;
      if (hashPattern.test(asset.hash)) stream.contentId = asset.hash.toLowerCase();
      return stream;
    }
  }
  return error('UNAVAILABLE');
}

function sessionTag(session) {
  return md5Hex(JSON.stringify([session.userid, session.token, session.mid || '', session.dfid || '']));
}

export function beginAuthorizedPlayback(context, ref, quality, session) {
  if (!session?.userid || !session.token) return error('AUTH_REQUIRED');
  if (!Object.prototype.hasOwnProperty.call(levels, quality)) return error('UNSUPPORTED');
  const mid = midFor(context, session);
  return {
    request: signedRequest(context, gateway + '/v1/user_verify', { module_id: 51 }, {
      router: 'trackercdngz.kugou.com', session: { ...session, mid },
    }),
    state: { stage: 'playback-verify', ref, quality, mid, sessionTag: sessionTag(session) },
  };
}

function authGrant(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_/.+=~-]{1,1024}$/.test(value);
}

function authorizedStream(body, quality) {
  if (Number(body.priv_status) !== 1 || (Array.isArray(body.fail_process) && body.fail_process.length)) {
    return error('UNAVAILABLE');
  }
  const ext = String(body.extName || '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(formats, ext) || !Array.isArray(body.url)) return error('UNAVAILABLE');
  const candidates = body.url.concat(Array.isArray(body.backupUrl) ? body.backupUrl : []);
  const uri = candidates.find(candidate => {
    if (typeof candidate !== 'string' || !/^https:\/\/webfs(?:\.[a-z0-9-]+)?\.kugou\.com\/[^\s\\#]+$/i.test(candidate)) {
      return false;
    }
    const path = candidate.split('?')[0].toLowerCase();
    return path.includes('/full/') && path.endsWith('.' + ext) && path.split('/').pop().includes('_qu' + quality + '_');
  });
  if (!uri) return error('UNAVAILABLE');
  const stream = { uri, mimeType: formats[ext], quality: levels[quality], cachePolicy: 'NO_STORE' };
  if (Number.isSafeInteger(body.fileSize) && body.fileSize > 0) stream.contentLength = body.fileSize;
  if (hashPattern.test(body.hash)) stream.contentId = body.hash.toLowerCase();
  return { result: stream };
}

export function resumeAuthorizedPlayback(context, state, body, session) {
  if (!session?.userid || !session.token || state.sessionTag !== sessionTag(session)) return error('AUTH_EXPIRED');
  const failure = apiError(body);
  if (failure) return failure;
  if (state.stage === 'playback-tracker') return authorizedStream(body, state.quality);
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
