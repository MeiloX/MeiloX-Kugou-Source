// SPDX-License-Identifier: GPL-3.0-only
import { signedRequest } from './kugou-api.js';

// Active badges used next to nicknames on KuGou's Concept VIP and growth pages.
// https://h5.kugou.com/apps/youth-app-vip/android/vip.html
// https://m3ws.kugou.com/webapp/growthSystem/android/static/index.html
const badges = {
  concept: ['概念版VIP', '54b6c4b0cdd56ab80d3667c690833779', '5b88bf53d7fa533a757b127543376211'],
  super: ['超级VIP', 'a4e4d6120df0611c55dc6a9688303d0d', '9041e2062c13a3b4d5bc9b8dd86924d5'],
  luxury: ['豪华VIP', '2b53b57162c52fa909674fec75fdff57', '825541137d60ec26bdf4a3d7bcdd51b2'],
  music: ['音乐包', 'f0df3eaa81179fac6a843e2441ef4ad9', '6b2524edf4b20c34a1d936aaecabe690'],
};

// Levels 1–8 have distinct monthly and annual assets. Level 9 uses a common crest.
const growthIcons = {
  super: {
    monthly: [
      '20220803100833587099', '20220803100833416158', '20220803100833888750', '20220803100833347036',
      '20220803100834223593', '20220803100927771567', '20220803100927656576', '20220803100928607114',
    ],
    annual: [
      '20220804164542939050', '20220804164543251344', '20220804164543461127', '20220804164543801155',
      '20220804164543775059', '20220804164708654830', '20220804164708628046', '20220804164709585157',
    ],
  },
  luxury: {
    monthly: [
      '20220803100047865498', '20220803100047203901', '20220803100047577619', '20220803100047871815',
      '20220803100048385989', '20220803100201596708', '20220803100201698888', '20220803100201226633',
    ],
    annual: [
      '20220803100245767415', '20220803100245936045', '20220803100245869708', '20220803100245671510',
      '20220803100245938898', '20220803100338542620', '20220803100339318733', '20220803100339655100',
    ],
  },
};

function badge(tier, annual, rawLevel) {
  const [name, monthlyIcon, annualIcon] = badges[tier];
  const label = annual ? '年费' + name : name;
  const level = Number(rawLevel);
  if (growthIcons[tier] && Number.isInteger(level) && level > 0) {
    const rank = Math.min(level, 9);
    const variant = annual ? 'annual' : 'monthly';
    const iconUrl = rank === 9
      ? (annual ? 'https://webvoobssdl.kugou.com/c2a913a2c982b6aa8d4edd1e60025eb1.png' : 'https://webvoobssdl.kugou.com/81acddb7c4859049cf6df64c5b6fa065.png')
      : 'https://imgessl.kugou.com/h5_pic/' + growthIcons[tier][variant][rank - 1] + '.png';
    return { label: label + ' Lv.' + rank, iconUrl };
  }
  return { label, iconUrl: 'https://webvoobssdl.kugou.com/' + (annual ? annualIcon : monthlyIcon) + '.png' };
}

export function membershipRequest(context, id) {
  // This is a public nickname decoration; the service needs no login credentials.
  const request = signedRequest(context, 'https://kugouvip.kugou.com/v2/batch_union_vipinfo', {}, {
    body: { get_type: '3', busi_type: 'concept', useridlist: [Number(id)], clientappid: '3116' },
  });
  request.errorResponse = true;
  return request;
}

export function accountMembership(response, id) {
  if (response.error || !(response.status >= 200 && response.status < 300)) return;
  let body;
  try { body = JSON.parse(response.body); } catch { return; }
  if (Number(body?.status) !== 1 || Number(body?.error_code ?? 0) !== 0) return;
  const products = body.data?.busi_vip?.[id];
  const concept = Array.isArray(products) && products.find(product => product?.busi_type === 'concept' &&
    product.product_type === 'svip' && Number(product.is_vip) === 1 && (product.userid == null || String(product.userid) === id));
  if (concept) return badge('concept', Number(concept.y_type) === 1);

  const main = body.data?.main_vip?.[id];
  if (!main || main.userid != null && String(main.userid) !== id) return;
  const music = Number(main.m_type), vip = Number(main.vip_type);
  if (Number(main.is_vip) === 1) {
    if (main.user_type & 16) return badge('super', main.user_y_type & 16, main.svip_level);
    if (vip === 6 || vip > 0 && vip < 5 && music > 0) return badge('luxury', main.y_type & 2, main.svip_level);
    return { label: '酷狗VIP' };
  }
  if (music >= 1 && music <= 4) return badge('music', main.y_type & 1);
}
