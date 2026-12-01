// SPDX-License-Identifier: GPL-3.0-only
import { signedRequest } from './kugou-api.js';

const base = 'https://lyrics.kugou.com';
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeLrc(content) {
  // QuickJS does not supply atob or TextDecoder. Decode within the host's
  // result budget and reject malformed UTF-8 before returning the lyrics.
  if (typeof content !== 'string' || content.length > 128 * 1024 ||
      content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return null;
  const pieces = [];
  let bits = 0;
  let pending = 0;
  let chunk = '';
  for (const character of content) {
    if (character === '=') break;
    bits = (bits << 6) | alphabet.indexOf(character);
    pending += 6;
    if (pending >= 8) {
      pending -= 8;
      chunk += '%' + ((bits >>> pending) & 255).toString(16).padStart(2, '0');
      if (chunk.length === 3072) {
        pieces.push(chunk);
        chunk = '';
      }
    }
  }
  try {
    return decodeURIComponent(pieces.join('') + chunk).replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

export function lyricsRequest(ref, context) {
  return {
    request: signedRequest(context, base + '/v1/search', {
      album_audio_id: ref.albumAudioId,
      appid: 3116, clientver: 11440, duration: 0, hash: ref.hash,
      keyword: '', lrctxt: 1, man: 'no'
    }, { defaults: false }),
    state: { stage: 'lyricSearch' }
  };
}

export function lyricsResponse(data, state, context) {
  if (Number(data.status) !== 200 && Number(data.status) !== 1) return { error: 'UNAVAILABLE' };
  if (state.stage === 'lyricSearch') {
    if (!Array.isArray(data.candidates)) return { error: 'INVALID_RESPONSE' };
    const candidate = data.candidates.find(row => /^[0-9]+$/.test(row?.id) &&
      typeof row.accesskey === 'string' && row.accesskey.length > 0 && row.accesskey.length <= 256);
    if (!candidate) return null;
    return {
      request: signedRequest(context, base + '/download', {
        ver: 1, client: 'android', id: candidate.id, accesskey: candidate.accesskey,
        fmt: 'lrc', charset: 'utf8'
      }),
      state: { stage: 'lyricDownload' }
    };
  }
  if (state.stage !== 'lyricDownload') return { error: 'INVALID_RESPONSE' };
  if (data.content === '') return null;
  const text = decodeLrc(data.content);
  return text ? { text } : { error: 'INVALID_RESPONSE' };
}
