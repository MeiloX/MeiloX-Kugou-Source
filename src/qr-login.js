// SPDX-License-Identifier: GPL-3.0-only
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { kugouAccount, resumeKugouAuth, sessionTag, verifyQrAccount } from './auth.js';
import { signedRequest } from './kugou-api.js';

const login = 'https://login-user.kugou.com/v2/';
const page = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=3116&';
const keyFormat = /^[A-Za-z0-9_-]{8,128}$/;
const ticketFormat = /^[A-Za-z0-9_-]{32}\.([A-Za-z0-9_-]{8,128})$/;
const fail = error => ({ error });

function attempt(context) {
  try { return JSON.parse(context.storage?.qrLoginAttempt || 'null'); } catch { return null; }
}

function ticketDigest(ticket) {
  // Tickets contain only ASCII. QuickJS does not require a TextEncoder here.
  return bytesToHex(sha256(Uint8Array.from(ticket, c => c.charCodeAt(0))));
}

function active(digest, context) {
  const current = attempt(context);
  return typeof digest === 'string' && current?.digest === digest && current.owner === sessionTag(context);
}

function clear(context) {
  const storage = { ...context.storage };
  delete storage.qrLoginAttempt;
  return storage;
}

function responseBody(response) {
  if (response.error) return fail(response.error === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK');
  if (response.status === 401 || response.status === 403) return fail('PERMISSION_DENIED');
  if (response.status !== 200) return fail('NETWORK');
  let body;
  try { body = JSON.parse(response.body); } catch { return fail('INVALID_RESPONSE'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_RESPONSE');
  if ([20028, '20028'].includes(body.error_code)) return fail('VERIFICATION_REQUIRED');
  if (![1, '1'].includes(body.status) || ![0, '0'].includes(body.error_code ?? 0)) return fail('UNAVAILABLE');
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return fail('INVALID_RESPONSE');
  return { data: body.data };
}

export function beginQrLogin(params, context) {
  if (params.feature !== 'login') return null;
  if (params.action === 'startQrLogin') {
    // The opaque UI ticket combines a host-generated nonce and the upstream
    // key. Only its digest survives the invocation in private plugin storage.
    const entropy = context.secureRandomBase64;
    if (typeof entropy !== 'string' || !/^[A-Za-z0-9+/]{32}/.test(entropy)) return fail('UNAVAILABLE');
    const nonce = entropy.slice(0, 32).replace(/\+/g, '-').replace(/\//g, '_');
    return {
      request: signedRequest(context, login + 'qrcode', {
        appid: 1001, type: 1, plat: 4, srcappid: 2919, qrcode_txt: page,
      }, { mode: 'web' }),
      state: { qrLogin: 'start', nonce, owner: sessionTag(context), previous: attempt(context)?.digest ?? null },
    };
  }
  if (params.action !== 'pollQrLogin' && params.action !== 'cancelQrLogin') return null;
  const ticket = params.parameters?.ticket;
  const parts = typeof ticket === 'string' && ticketFormat.exec(ticket);
  const digest = parts && ticketDigest(ticket);
  const current = active(digest, context);
  if (params.action === 'cancelQrLogin') return current ? { result: true, storage: clear(context) } : { result: true };
  if (!current) return fail('CANCELLED');
  return {
    request: signedRequest(context, login + 'get_userinfo_qrcode', {
      appid: 3116, srcappid: 2919, plat: 4, qrcode: parts[1],
    }, { mode: 'web' }),
    state: { qrLogin: 'poll', digest },
  };
}

export function onQrLoginResponse(response, state, context) {
  if (state.qrLogin === 'start') {
    if (state.owner !== sessionTag(context) || (attempt(context)?.digest ?? null) !== state.previous) return fail('CANCELLED');
    const body = responseBody(response);
    if (body.error) return body;
    const key = body.data.qrcode;
    if (typeof key !== 'string' || !keyFormat.test(key)) return fail('INVALID_RESPONSE');
    const ticket = state.nonce + '.' + key;
    return {
      result: { ticket, url: page + 'qrcode=' + key },
      storage: { ...context.storage, qrLoginAttempt: JSON.stringify({ digest: ticketDigest(ticket), owner: state.owner }) },
    };
  }
  if (!active(state.digest, context)) return fail('CANCELLED');
  if (state.qrLogin === 'profile') {
    const original = kugouAccount(context);
    if (original && state.profile?.session?.userid !== original.userid) return fail('PERMISSION_DENIED');
    const verified = resumeKugouAuth('feature.invoke', response, state.profile, context);
    if (original && ['AUTH_REQUIRED', 'AUTH_EXPIRED'].includes(verified?.error)) return fail('PERMISSION_DENIED');
    if (!verified?.result?.authenticated || !verified.storage) return verified?.error ? verified : fail('INVALID_RESPONSE');
    return { result: { state: 'authenticated', authenticated: true }, storage: verified.storage };
  }
  if (state.qrLogin !== 'poll') return fail('INVALID_RESPONSE');
  const body = responseBody(response);
  if (body.error) return body;
  switch (body.data.status) {
    case 0:
    case '0': return { result: { state: 'expired', authenticated: false }, storage: clear(context) };
    case 1:
    case '1': return { result: { state: 'pending', authenticated: false } };
    case 2:
    case '2': return { result: { state: 'scanned', authenticated: false } };
    case 4:
    case '4': {
      const profile = verifyQrAccount(context, body.data);
      if (!profile.request) return profile;
      const original = kugouAccount(context);
      if (original && profile.state.session.userid !== original.userid) return fail('PERMISSION_DENIED');
      return { request: profile.request, state: { qrLogin: 'profile', digest: state.digest, profile: profile.state } };
    }
    default: return fail('UNAVAILABLE');
  }
}
