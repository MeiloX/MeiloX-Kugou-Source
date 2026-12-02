// SPDX-License-Identifier: GPL-3.0-only
import { md5Hex, signedRequest } from './kugou-api.js';
import { accountMembership, membershipRequest } from './membership.js';
import { artwork, catalogText } from './tracks.js';

const loginUrl = 'https://m.kugou.com/loginReg.php?act=login&appid=3116&logintype=account' +
  '&url=https%3A%2F%2Fm.kugou.com%2Findex.php%3Faflogin%3Dtrue';
const restoreUrl = 'https://m.kugou.com/index.php?aflogin=true';
const profileUrl = 'https://gateway.kugou.com/v3/get_my_info';
export const modulus = BigInt('0xc40a2d0da76511f3bb1cc2bbd3afbd8bea83b4d6b05b6c13eb8920c53f1af7679' +
  'b32ba0d0edb843240ef1b836efed3ee240734c14c1399fd6594d16af22f52525d14d72e0155c6dcc8638d4f' +
  '7bb94f3a0b1f4c29f991972f2a160a25eb0a9e724336be7f69bbd319ffab1c6dd8470b021dc434f3faba89f4a2a01b33bdbdd08b');

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function readFields(input, separator, mapping, fields) {
  for (const item of input.split(separator)) {
    const at = item.indexOf('=');
    if (at < 1) continue;
    const key = item.slice(0, at).trim();
    if (!Object.prototype.hasOwnProperty.call(mapping, key)) continue;
    const name = mapping[key];
    const value = item.slice(at + 1).trim();
    if (name === 'KuGoo') {
      // The official login page emits an ampersand-separated cookie. Some
      // exporters encode the entire cookie value in addition to its fields.
      const nested = value.includes('=') ? value : decode(value);
      if (!readFields(nested, '&', { a_id: 'appid', KugooID: 'userid', t: 'token' }, fields)) return false;
    } else {
      const decoded = decode(value);
      if (name in fields && fields[name] !== decoded) return false;
      fields[name] = decoded;
    }
  }
  return true;
}

function normalized(fields) {
  if (!fields || typeof fields.userid !== 'string' || !/^[1-9]\d{0,15}$/.test(fields.userid) ||
      !Number.isSafeInteger(Number(fields.userid)) || !validToken(fields.token)) return null;
  // Sessions saved before QR authorization used the isolated web profile.
  const result = { userid: fields.userid, token: fields.token, kind: fields.kind === 'qr' ? 'qr' : 'web' };
  for (const key of ['mid', 'dfid', 'vip_token']) {
    if (validToken(fields[key])) result[key] = fields[key];
  }
  if (typeof fields.vip_type === 'string' && /^\d{1,3}$/.test(fields.vip_type)) result.vip_type = fields.vip_type;
  return result;
}

function validToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._+/=~-]{1,512}$/.test(value);
}

function cookieFields(cookie) {
  if (typeof cookie !== 'string' || cookie.length > 16384 || /[\u0000-\u001f\u007f]/.test(cookie)) return null;
  const fields = Object.create(null);
  const mapping = { userid: 'userid', token: 'token', KuGoo: 'KuGoo', kg_mid: 'mid', KUGOU_API_MID: 'mid',
    dfid: 'dfid', kg_dfid: 'dfid', vip_token: 'vip_token', vip_type: 'vip_type' };
  if (!readFields(cookie, ';', mapping, fields) || ('appid' in fields && fields.appid !== '3116')) return null;
  return fields;
}

function configTag(context) {
  return md5Hex(String(context.config?.cookie || '').trim());
}

export function kugouAccount(context) {
  if (context.storage?.configTag === configTag(context)) {
    try { return normalized(JSON.parse(context.storage.session)); } catch { return null; }
  }
  return normalized(cookieFields(context.config?.cookie));
}

export function sessionTag(context) {
  return md5Hex(JSON.stringify([configTag(context), context.storage?.configTag || '', context.storage?.session || '']));
}

// The self-profile endpoint takes a fixed 128-byte, right-zero-padded JSON
// block under the Concept client public key. The public exponent is 65537.
export function profileProof(session, clienttime) {
  const data = JSON.stringify({ token: session.token, clienttime });
  if (data.length > 128) return null;
  const hex = Array.from(data, char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(256, '0');
  const block = BigInt('0x' + hex);
  let power = block;
  for (let i = 0; i < 16; i++) power = power * power % modulus;
  return (power * block % modulus).toString(16).toUpperCase().padStart(256, '0');
}

function selfProfile(context, action, session, webStep) {
  const clienttime = Math.floor(Date.now() / 1000);
  const p = profileProof(session, clienttime);
  if (!p) return { error: 'INVALID_RESPONSE' };
  const request = signedRequest(context, profileUrl, { plat: 1 }, { session, router: 'usercenter.kugou.com',
    body: { visit_time: clienttime, usertype: 1, p, userid: Number(session.userid) } });
  return { request, state: { stage: 'auth-profile', action, session, tag: sessionTag(context), webStep } };
}

// QR and web authorization commit through the same authenticated self-profile read.
export function verifyQrAccount(context, data) {
  if (typeof data?.userid !== 'string' && typeof data?.userid !== 'number') return { error: 'INVALID_RESPONSE' };
  const session = normalized({ userid: String(data?.userid ?? ''), token: data?.token, kind: 'qr',
    vip_token: data?.vip_token, vip_type: String(data?.vip_type ?? '') });
  return session ? selfProfile(context, 'webLogin', session) : { error: 'INVALID_RESPONSE' };
}

function webAuthorization(context, restore) {
  const parameters = { url: restore ? restoreUrl : loginUrl, title: '酷狗概念版', allowedHosts: ['*.kugou.com'],
    cookieHosts: ['m.kugou.com'], cookieNames: ['KuGoo', 'kg_mid', 'kg_dfid'] };
  if (restore) parameters.allowEmptyCookies = true;
  return { result: { hostEffect: { type: 'web.auth', parameters },
    continuation: { action: 'webLogin', tag: sessionTag(context), restore } } };
}

export function beginKugouAuth(operation, params, context) {
  if (operation === 'account.get') {
    const session = kugouAccount(context);
    return session ? selfProfile(context, 'account', session) : { result: null };
  }
  if (operation === 'feature.invoke' && params.feature === 'account') {
    if (!['accountProfile', 'accountDetail'].includes(params.action)) return null;
    const session = kugouAccount(context);
    if (!session) return { error: 'AUTH_REQUIRED' };
    if (params.action === 'accountDetail' && params.parameters?.userId !== session.userid) return { error: 'NOT_FOUND' };
    return selfProfile(context, params.action, session);
  }
  if (operation !== 'feature.invoke' || params.feature !== 'login') return null;
  if (params.action === 'logout') {
    const storage = { ...context.storage, configTag: configTag(context) };
    delete storage.session;
    delete storage.qrLoginAttempt;
    return { result: true, storage };
  }
  if (params.action === 'sessionState') {
    const session = kugouAccount(context);
    return session ? selfProfile(context, 'sessionState', session) : { result: { authenticated: false, kind: null } };
  }
  if (params.action !== 'webLogin') return { error: 'UNSUPPORTED' };
  const original = kugouAccount(context);
  const resumed = params.parameters?.$continuation;
  if (!resumed) return webAuthorization(context, original?.kind === 'web');
  if (resumed.state?.action !== 'webLogin') return { error: 'INVALID_RESPONSE' };
  if (resumed.state.tag !== sessionTag(context)) return { error: 'CANCELLED' };
  if (!resumed.effect?.ok) {
    return { error: ['CANCELLED', 'NETWORK', 'TIMEOUT', 'PERMISSION_DENIED', 'UNSUPPORTED'].includes(resumed.effect?.code)
      ? resumed.effect.code : 'UNAVAILABLE' };
  }
  const restore = resumed.state.restore === true && original?.kind === 'web';
  const cookies = resumed.effect.result?.cookies;
  if (!cookies || typeof cookies !== 'object' || Array.isArray(cookies)) return { error: 'INVALID_RESPONSE' };
  if (cookies.KuGoo == null || cookies.KuGoo === '') {
    return restore ? webAuthorization(context, false) : { error: original ? 'PERMISSION_DENIED' : 'AUTH_REQUIRED' };
  }
  if (typeof cookies.KuGoo !== 'string' || cookies.KuGoo.includes(';')) return { error: 'INVALID_RESPONSE' };
  const fields = ['KuGoo=' + cookies.KuGoo];
  for (const key of ['kg_mid', 'kg_dfid']) {
    if (!cookies[key]) continue;
    if (!validToken(cookies[key])) return { error: 'INVALID_RESPONSE' };
    fields.push(key + '=' + cookies[key]);
  }
  const candidate = cookieFields(fields.join('; '));
  if (!candidate) return { error: 'INVALID_RESPONSE' };
  if (original && candidate.userid && candidate.userid !== original.userid) return { error: 'PERMISSION_DENIED' };
  if (restore && (!candidate.userid || !candidate.token)) return webAuthorization(context, false);
  const session = normalized(candidate);
  if (!session) return { error: original ? 'PERMISSION_DENIED' : 'AUTH_EXPIRED' };
  return selfProfile(context, 'webLogin', session, restore ? 'restore' : 'form');
}

export function resumeKugouAuth(operation, response, state, context) {
  if (state?.stage === 'auth-membership') {
    if (sessionTag(context) !== state.tag) return { error: 'CANCELLED' };
    const membership = accountMembership(response, state.id);
    const result = state.result;
    if (!membership) return { result };
    if (result.profile) return { result: { ...result, profile: { ...result.profile, membership } } };
    return { result: { ...result, membership } };
  }
  if (state?.stage !== 'auth-profile') return null;
  const action = state.action;
  if (operation !== (action === 'account' ? 'account.get' : 'feature.invoke') ||
      !['account', 'webLogin', 'sessionState', 'accountProfile', 'accountDetail'].includes(action)) return { error: 'INVALID_RESPONSE' };
  if (sessionTag(context) !== state.tag) return { error: 'CANCELLED' };
  if (response.error) return { error: response.error === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK' };
  // A rejected web candidate must not invalidate the host's current account.
  const rejected = state.webStep && kugouAccount(context) ? 'PERMISSION_DENIED' : 'AUTH_EXPIRED';
  const expired = () => state.webStep === 'restore' ? webAuthorization(context, false) : { error: rejected };
  if (response.status === 401) return expired();
  if (response.status !== 403 && !(response.status >= 200 && response.status < 300)) return { error: 'NETWORK' };
  let body;
  try { body = JSON.parse(response.body); } catch { return { error: response.status === 403 ? 'PERMISSION_DENIED' : 'INVALID_RESPONSE' }; }
  const code = Number(body?.error_code ?? 0);
  // The user center reports an expired login as 20017 and rejects an invalid
  // user/token pair with 20018. Other service errors do not revoke the login.
  if (code === 20017 || code === 20018) return expired();
  if (code === 20028) return { error: 'VERIFICATION_REQUIRED' };
  if (response.status === 403) return { error: 'PERMISSION_DENIED' };
  if (body?.status == null || ![0, 1].includes(Number(body.status))) return { error: 'INVALID_RESPONSE' };
  if (Number(body.status) === 0 || code !== 0) return { error: 'UNAVAILABLE' };
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'INVALID_RESPONSE' };

  // get_my_info authenticates the submitted userid and token. Its self profile
  // often omits userid. Keep checking every ID the service does return.
  const id = state.session.userid;
  const ids = [data.userid, data.user_id, data.userId, data.uid].filter(value => value != null);
  if (ids.some(value => String(value) !== id)) return { error: rejected };
  const name = [data.nickname, data.nick_name, data.nickName, data.username, data.user_name, data.login_name]
    .find(value => typeof value === 'string' && value.trim());
  if (!ids.length && !name && !(Number(data.rtime) > 0)) return { error: 'INVALID_RESPONSE' };
  const displayName = name ? name.trim().slice(0, 1000) : id;
  const account = { accountId: id, displayName };
  const pic = data.pic || data.pic_url || data.photo || data.userpic || data.user_pic || data.avatar || data.imgurl;
  if (typeof pic === 'string' && /^https?:\/\/([\w-]+\.)*(kugou\.com|kgimg\.com)\//i.test(pic)) {
    account.avatarUrl = pic.replace(/^http:/i, 'https:');
  }
  const withMembership = result => ({ request: membershipRequest(context, id),
    state: { stage: 'auth-membership', id, tag: state.tag, result } });
  if (action === 'accountProfile' || action === 'accountDetail') {
    const profile = { id, nickname: displayName, avatarUrl: artwork(pic),
      signature: catalogText(data.descri || data.signature || data.des, 1000) || undefined,
      follows: profileCount(data.follows ?? data.fol_num ?? data.follow_num),
      followers: profileCount(data.fans ?? data.fan_num ?? data.fans_num) };
    if (action === 'accountProfile') return withMembership(profile);
    const registered = Number(data.rtime ?? data.reg_time ?? data.regtime ?? data.addtime);
    const now = Number(data.servertime ?? data.server_time) || Math.floor(Date.now() / 1000);
    const createDays = Number.isSafeInteger(registered) && registered > 0 && registered <= now
      ? Math.floor((now - registered) / 86400) : undefined;
    return withMembership({ profile, createDays, level: profileCount(data.level) });
  }
  if (action === 'account') return withMembership(account);
  if (action === 'sessionState') return { result: { authenticated: true, kind: state.session.kind, ...account } };
  const session = { ...state.session };
  if (data.vip_type != null && /^\d{1,3}$/.test(String(data.vip_type))) session.vip_type = String(data.vip_type);
  if (validToken(data.vip_token)) session.vip_token = data.vip_token;
  const storage = { ...context.storage, configTag: configTag(context), session: JSON.stringify(session) };
  delete storage.qrLoginAttempt;
  return { result: { authenticated: true, ...account }, storage };
}

function profileCount(value) {
  if (value == null || !/^\d+$/.test(String(value))) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) && count <= 2147483647 ? count : undefined;
}
