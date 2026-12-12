// SPDX-License-Identifier: GPL-3.0-only
// An audio hash can appear on several releases. KuGou checks the album and
// recording IDs as well as the file hash when resolving playback rights.
const hashPattern = /^[0-9a-f]{32}$/i;
const numericId = /^[0-9]{1,20}$/;

export function positiveId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return undefined;
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : undefined;
}

export function artwork(...candidates) {
  for (const value of candidates) {
    if (typeof value === 'string' && value.length <= 8192 &&
        /^https?:\/\/(?:[a-z0-9-]+\.)+(?:kugou\.com|kgimg\.com)\/[^\s\\#]+$/i.test(value)) {
      return value.replace(/^http:/i, 'https:').replace(/\{size\}/g, '400');
    }
  }
}

export function trackArtwork(row) {
  if (!row) return undefined;
  const cover = artwork(row.album_info?.cover, row.album_info?.sizable_cover, row.album_sizable_cover,
    row.AlbumImage, row.cover, row.Image, row.audio_info?.trans_param?.union_cover, row.trans_param?.union_cover,
    row.copyright?.trans_param_departed?.union_cover, row.info?.image);
  if (cover) return cover;
  const authors = row.authors || row.singerinfo || row.Singers;
  for (const author of Array.isArray(authors) ? authors : []) {
    const avatar = artwork(author?.base?.avatar, author?.sizable_avatar, author?.avatar);
    if (avatar) return avatar;
  }
}

export function encodeTrackId(ref) {
  if (typeof ref?.hash !== 'string' || !hashPattern.test(ref.hash)) return null;
  const album = String(ref.albumId || '0');
  const recording = String(ref.albumAudioId || '0');
  if (!numericId.test(album) || !numericId.test(recording)) return null;
  return [ref.hash.toLowerCase(), album, recording].join(':');
}

export function decodeTrackId(id) {
  if (typeof id !== 'string') return null;
  const parts = id.split(':');
  if (parts.length !== 3) return null;
  const [hash, albumId, albumAudioId] = parts;
  const ref = { hash, albumId, albumAudioId };
  return encodeTrackId(ref) === id ? ref : null;
}

export function catalogText(value, limit = 1000) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

// The Concept cloud library accepts the same entry for a favorite and an ordinary playlist.
export function cloudTrackEntry(ref, track) {
  const wireId = value => Number.isSafeInteger(Number(value)) ? Number(value) : value;
  const credits = track.artists.map(credit => typeof credit === 'string' ? credit : credit.name).filter(Boolean).join('、');
  return {
    number: 1, name: credits ? credits + ' - ' + track.title : track.title, hash: ref.hash.toUpperCase(),
    album_id: wireId(positiveId(ref.albumId) || track.album?.albumId || '0'), mixsongid: wireId(ref.albumAudioId),
    timelen: Math.floor((track.durationMs || 0) / 1000), size: 0, sort: 0, bitrate: 0,
  };
}

export function confirmsCloudAddition(data, expected, listId, userid, before, after) {
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after <= before) return false;
  const rows = data?.info ?? data?.data;
  if (!Array.isArray(rows) || !expected?.length || rows.length !== expected.length) return false;
  const remaining = new Map(expected.map(entry => [positiveId(entry.mixsongid), entry]));
  if (remaining.has(undefined) || remaining.size !== rows.length) return false;
  const files = new Set();
  for (const row of rows) {
    const recording = positiveId(row?.mixsongid ?? row?.add_mixsongid ?? row?.album_audio_id);
    const file = positiveId(row?.fileid ?? row?.file_id);
    const entry = remaining.get(recording);
    if (!entry || !file || files.has(file) || ![1, '1'].includes(row.code) ||
        typeof row.hash !== 'string' || row.hash.toUpperCase() !== entry.hash ||
        positiveId(row.album_id) && positiveId(entry.album_id) && String(row.album_id) !== String(entry.album_id) ||
        row.userid != null && String(row.userid) !== userid ||
        (row.listid ?? row.list_id) != null && String(row.listid ?? row.list_id) !== String(listId) ||
        ![0, '0'].includes(row.error_code ?? row.errcode ?? 0)) return false;
    files.add(file);
    remaining.delete(recording);
  }
  return !remaining.size;
}

export function toHostTrack(row) {
  const trackId = encodeTrackId(row?.ref);
  const title = catalogText(row?.title);
  if (!trackId || !title) return null;
  const artists = [];
  for (const credit of row.artists || []) {
    const name = catalogText(typeof credit === 'string' ? credit : credit?.name);
    if (name) artists.push(credit?.artistId ? { name, artistId: credit.artistId } : name);
    if (artists.length === 50) break;
  }
  const duration = Math.round(row.durationMs);
  const track = { trackId, title, artists, durationMs: Number.isSafeInteger(duration) && duration >= 0 ? duration : 0 };
  if (typeof row.album === 'string') track.album = catalogText(row.album);
  else if (row.album) track.album = { ...row.album, title: catalogText(row.album.title) };
  if (row.artworkUrl && row.artworkUrl.length <= 8192) track.artworkUrl = row.artworkUrl;
  return track;
}
