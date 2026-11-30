import { setTimeout as delay } from 'node:timers/promises';
import { BotError } from '../browser.js';
import { matchCampaign, campaignExclusionReason } from '../filters.js';
import { planProof, choiceLabel, validChoice } from '../approvals.js';
import { PLATFORMS, seoulDate } from '../platforms.js';
import { SiteClient, notSubmitted, clipMessage } from './base.js';
import { profileSizes } from './29cm.js';

export const ORIGIN = 'https://gift.kakao.com';
const API = '/a/partner-trial/api/v1/trial-campaigns';
const ADDRESS_API = '/a/gift-order/v2/delivery/userlist';
const wishApi = productId => `/a/product-detail/v1/items/${productId}/wishes/wish`;
const PAGE_SIZE = 50;

// 아래 함수들은 Orca 탭(gift.kakao.com) 안에서 실행됩니다. 바깥 변수를 참조하지 않습니다.
// 사이트와 같은 쿠키 로그인을 씁니다.

async function kgRequest({ url, timeout }) {
  try {
    const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(timeout) });
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, json };
  } catch { return { status: 0, json: null }; }
}

/** 기본 배송지가 정확히 하나인지만 확인합니다. 주소·연락처는 탭 밖으로 꺼내지 않습니다. */
async function kgAddressCheck({ url, timeout }) {
  try {
    const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(timeout) });
    if (response.status !== 200) return { status: response.status, primary: 0 };
    const list = (await response.json())?.shoppingAddressList;
    return { status: 200, primary: Array.isArray(list) ? list.filter(a => a?.isDefault === true && a.isInvalid !== true).length : 0 };
  } catch { return { status: 0, primary: 0 }; }
}

/**
 * 선물하기 신청서와 같은 요청을 보냅니다: 공고·상품·옵션과 기본 배송지 번호.
 * 배송지는 탭 안에서만 읽어 번호만 요청에 넣고, 결과에는 응답 상태와 서버 안내 문구만 담습니다.
 */
async function kgApply({ url, addressUrl, campaignId, productId, optionId, shipping, timeout }) {
  const body = { campaignId, productId, ...(optionId === null ? {} : { optionId }) };
  if (shipping) {
    let list;
    try {
      const response = await fetch(addressUrl, { credentials: 'include', signal: AbortSignal.timeout(timeout) });
      if (response.status !== 200) return { stage: 'address', status: response.status };
      list = (await response.json())?.shoppingAddressList;
    } catch { return { stage: 'address', status: 0 }; }
    const primary = Array.isArray(list) ? list.filter(a => a?.isDefault === true && a.isInvalid !== true) : [];
    if (primary.length !== 1 || !Number.isSafeInteger(primary[0].addressId)) return { stage: 'address', status: 200, primary: primary.length };
    body.deliveryAddress = { addressId: primary[0].addressId, deliveryRequestMessageName: 'NONE', deliveryRequestSelfMessage: '', isDefault: true };
  }
  try {
    const response = await fetch(url, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    let json = null;
    try { json = await response.json(); } catch {}
    return { stage: 'apply', status: response.status,
      message: typeof json?.errorMessage === 'string' ? json.errorMessage : null,
      errorName: typeof json?.errorName === 'string' ? json.errorName : null };
  } catch { return { stage: 'apply', status: 0 }; }
}

/** 옵션마다 선택지 하나. 옵션이 없는 상품은 '기본 구성' 하나입니다(옵션 번호 자리에 상품 번호). */
export function optionChoices(detail) {
  const productUniqueId = String(detail.productId), productName = detail.campaignTitle;
  const choice = (optionNo, steps, selectedSize, index) => ({ productUniqueId, optionNo, productName, selectedSize,
    choiceKey: `옵션${index + 1}`, selectionKind: 'option', steps });
  if (!Array.isArray(detail.options) || !detail.options.length) return [choice(detail.productId, ['NONE'], '기본 구성', 0)];
  return detail.options.map((option, index) => {
    const value = String(option?.value ?? '').trim();
    const steps = value.split(/\s+\/\s+/).map(step => step.trim()).filter(Boolean);
    return choice(option?.id, steps.length ? steps : [value], steps.at(-1) ?? value, index);
  }).filter(validChoice);
}

/** 선물하기 전시 카테고리(대·중분류)로 여성 전용·키즈·뷰티를 구분합니다. */
export function categoryInfo(views) {
  const list = Array.isArray(views) ? views : [];
  const names = list.flatMap(v => [v?.ldisplayCategoryName, v?.mdisplayCategoryName]).filter(name => typeof name === 'string' && name);
  const middles = list.map(v => v?.mdisplayCategoryName).filter(Boolean);
  const main = list.find(v => v?.representative) ?? list[0];
  const female = /여성|우먼|women|레이디/i, maleOrShared = /남성|맨즈|men\b|공용|유니섹스|unisex/i;
  return {
    label: [main?.ldisplayCategoryName, main?.mdisplayCategoryName].filter(Boolean).join(' > '),
    kids: names.some(name => /유아|아동|키즈|출산|베이비|kids/i.test(name)),
    womenOnly: middles.some(name => female.test(name)) && !names.some(name => maleOrShared.test(name)),
    beauty: names.some(name => /뷰티|화장품|beauty/i.test(name)),
  };
}

export function exclusionReason(campaign, views, config) {
  const info = categoryInfo(views);
  if (info.kids && config.excludeCategories?.includes('키즈')) return '키즈 제외';
  if (config.gender === 'M' && info.womenOnly) return '여성 상품 제외';
  return campaignExclusionReason({ ...campaign, category: info.beauty ? '뷰티' : info.label }, config);
}

const inWindow = (detail, now = Date.now()) => detail.campaignStatus === 'IN_PROGRESS'
  && Date.parse(detail.recruitStartAt) <= now && now <= Date.parse(detail.recruitEndAt);

/** 남은 일수로 한국 날짜 마감일을 계산합니다(0 = 오늘 마감). */
export function endDateFrom(remainingDays, now = Date.now()) {
  if (!Number.isSafeInteger(remainingDays) || remainingDays < 0) return undefined;
  return seoulDate(new Date(now + remainingDays * 24 * 60 * 60 * 1000).toISOString());
}

export class KakaoGiftClient extends SiteClient {
  constructor(tab, config, { origin = ORIGIN } = {}) {
    // 체험단 화면은 PC에서 막혀 있으므로 PC에서도 열리는 체험단 기획전 페이지에서 API를 부릅니다.
    super(tab, config, { origin, startPath: '/page/33325', siteName: '카카오 선물하기' });
    this.prepared = null;
  }
  async request(path, what) {
    const response = await this.inPage(kgRequest, { url: `${this.origin}${path}` });
    this.checkBlocked(response, what);
    return response;
  }
  async isLoggedIn() {
    const response = await this.request(`${API}/apply?page=0&size=1`, '로그인 확인');
    return response.status === 200 && Array.isArray(response.json?.contents);
  }
  async scan(signal) {
    await this.goto(this.startPath);
    const found = new Map(), now = Date.now();
    let complete = false;
    for (let page = 0; page < this.config.maxPages; page++) {
      signal?.throwIfAborted();
      const query = new URLSearchParams({ page: String(page), size: String(PAGE_SIZE), sortProperty: 'CREATED_AT', sortDir: 'DESC', status: 'IN_PROGRESS' });
      const response = await this.request(`${API}?${query}`, '공고 목록');
      const data = response.json;
      if (response.status !== 200 || !Array.isArray(data?.contents) || typeof data.isLast !== 'boolean') {
        throw new BotError('source-changed', '카카오 선물하기 체험단 목록 응답 형식이 변경됐습니다.', true);
      }
      for (const item of data.contents) {
        if (!PLATFORMS.kakao.idPattern.test(item?.campaignId ?? '') || typeof item.campaignTitle !== 'string'
          || !Number.isSafeInteger(item.productId)) throw new BotError('source-changed', '카카오 체험단 번호·상품을 확인할 수 없습니다.', true);
        const brand = String(item.brand?.name ?? '').trim();
        const campaign = { id: item.campaignId, title: item.campaignTitle, brand, productId: String(item.productId),
          category: categoryInfo(item.displayCategoryViews).label || undefined,
          endDate: endDateFrom(item.remainingDays, now), applicants: item.applicationCount, recruitment: item.recruitmentCount,
          // 체험단 화면은 로그인해야 열리므로 슬랙에는 로그인 없이 열리는 상품 상세 링크를 보냅니다.
          url: `${this.origin}/product/${item.productId}` };
        // 목록에도 전시 카테고리가 있어 여성 전용·키즈 공고는 상세를 읽기 전에 거릅니다.
        if (exclusionReason(campaign, item.displayCategoryViews, this.config)) continue;
        if (matchCampaign(campaign, this.config)) found.set(campaign.id, campaign);
      }
      if (data.isLast) { complete = true; break; }
      await delay(this.config.actionDelayMs, undefined, { signal });
    }
    return { campaigns: [...found.values()], complete };
  }
  async detail(id) {
    const response = await this.request(`${API}/${encodeURIComponent(id)}`, '공고 상세');
    if (response.status === 401) throw new BotError('login-required', '카카오 선물하기 로그인이 필요합니다. npm run kakao:login으로 Orca 탭에서 로그인하세요.', true);
    const detail = response.json;
    if (response.status !== 200 || detail?.campaignId !== id || !Number.isSafeInteger(detail.productId)
      || typeof detail.campaignTitle !== 'string' || typeof detail.applied !== 'boolean') {
      throw new BotError('source-changed', '카카오 선물하기 체험단 상세 응답 형식이 변경됐습니다.', true);
    }
    return detail;
  }
  /** 사이트는 위시 대상 공고를 '친구 공개 위시'에 담아야 신청 화면으로 넘어가게 합니다. */
  async wishedPublic(productId) {
    const response = await this.request(wishApi(productId), '위시 확인');
    if (response.status === 401) throw new BotError('login-required', '카카오 선물하기 로그인이 필요합니다. npm run kakao:login으로 Orca 탭에서 로그인하세요.', true);
    if (response.status !== 200 || typeof response.json?.wished !== 'boolean') throw new BotError('source-changed', '카카오 위시 응답 형식이 변경됐습니다.', true);
    return response.json.wished === true && response.json.visibleTo === 'others';
  }
  /** 공고 상세로 옵션을 정합니다. 슬랙에서 고른 옵션(decision)이 있어야 신청 계획이 됩니다. */
  async plan(campaign, decision = null) {
    const detail = await this.detail(campaign.id);
    if (detail.applied) return { status: 'already-applied', reason: '사이트에서 이미 신청한 체험단입니다.' };
    if (!inWindow(detail)) return { status: 'skipped', reason: '모집 기간이 아닙니다.' };
    const category = categoryInfo(detail.displayCategoryViews).label || undefined;
    const excluded = exclusionReason({ ...campaign, title: detail.campaignTitle }, detail.displayCategoryViews, this.config);
    if (excluded) return { status: 'skipped', reason: excluded, category };
    const choices = optionChoices(detail);
    if (!choices.length) return { status: 'skipped', reason: '신청 가능한 옵션을 확인할 수 없습니다.', category };
    const base = { eventId: campaign.id, category, wishRequired: detail.wishable === true };
    const chosen = decision && choices.find(c => c.productUniqueId === decision.productUniqueId && c.optionNo === decision.optionNo);
    const recommended = profileSizes(choices, this.config.profile);
    const wishNote = detail.wishable ? ' (신청하려면 위시 친구 공개 필요)' : '';
    if (chosen) return { ...base, status: 'planned', ...chosen, choices, reason: `슬랙에서 선택한 옵션: ${choiceLabel(chosen)}` };
    return { ...base, status: 'needs-size-review', selectionKind: 'option',
      reason: (decision ? '선택한 옵션이 사이트에서 바뀌었습니다. 다시 선택해 주세요.' : '신청할 옵션을 선택해 주세요.') + wishNote,
      review: { productUniqueId: String(detail.productId), productName: detail.campaignTitle, productUrl: `${this.origin}/product/${detail.productId}`,
        availableSizes: [...new Set(choices.map(c => c.selectedSize))], measurements: [], choices,
        ...(recommended.length ? { recommendation: { productUniqueId: String(detail.productId), sizes: recommended } } : {}) } };
  }
  async prepare(plan) {
    this.prepared = null;
    await this.goto(this.startPath);
    if (!await this.isLoggedIn()) throw new BotError('login-required', '카카오 선물하기 로그인이 필요합니다. npm run kakao:login으로 Orca 탭에서 로그인하세요.', true);
    const detail = await this.detail(plan.eventId);
    if (detail.applied) throw new BotError('already-applied', '사이트에서 이미 신청한 체험단입니다.');
    if (!inWindow(detail)) throw new BotError('closed', '모집 기간이 끝나 신청하지 않습니다.');
    if (!optionChoices(detail).some(choice => planProof(choice) === planProof(plan))) {
      throw new BotError('option-changed', '선택한 옵션이 사이트에서 바뀌어 신청하지 않습니다.');
    }
    // 사이트와 같이, 위시 대상 공고는 친구 공개 위시에 담겨 있어야 신청합니다. 봇은 위시를 대신 담지 않습니다.
    if (detail.wishable === true && !await this.wishedPublic(detail.productId)) {
      throw new BotError('wish-required', '이 공고는 상품을 위시에 "친구 공개"로 담아야 신청할 수 있습니다. 카카오톡 앱에서 담아 두면 다음 확인 때 다시 신청합니다.');
    }
    const shipping = detail.itemType === 'Shipping';
    if (shipping) {
      const address = await this.inPage(kgAddressCheck, { url: `${this.origin}${ADDRESS_API}` });
      this.checkBlocked(address, '배송지');
      if (address.status === 401) throw new BotError('login-required', '카카오 선물하기 로그인이 필요합니다. npm run kakao:login으로 Orca 탭에서 로그인하세요.', true);
      if (address.status !== 200) throw new BotError('source-changed', '카카오 배송지 목록을 읽지 못했습니다.', true);
      if (address.primary !== 1) throw new BotError('address-required', '카카오 기본 배송지를 하나 등록해야 합니다.', true);
    }
    this.prepared = { eventId: plan.eventId, productId: detail.productId, shipping,
      optionId: Array.isArray(detail.options) && detail.options.length ? plan.optionNo : null };
  }
  /** 서버 응답이 애매하면 공고의 신청 여부로 다시 확인합니다. */
  async appliedNow(id) {
    try { return (await this.detail(id)).applied === true; }
    catch { return null; }
  }
  async submit(plan) {
    if (this.prepared?.eventId !== plan.eventId) throw new BotError('unexpected-page', '신청 준비가 끝나지 않은 공고라 제출하지 않습니다.', true);
    const { productId, optionId, shipping } = this.prepared;
    this.prepared = null;
    const response = await this.inPage(kgApply, { url: `${this.origin}${API}/apply`, addressUrl: `${this.origin}${ADDRESS_API}`,
      campaignId: plan.eventId, productId, optionId, shipping });
    const loginExpired = () => notSubmitted('login-required', '카카오 로그인이 만료되어 신청하지 않았습니다. npm run kakao:login으로 다시 로그인하세요.', true);
    if (response.stage === 'address') {
      if (response.status === 401) throw loginExpired();
      throw notSubmitted('address-required', response.primary === undefined
        ? '카카오 배송지를 읽지 못해 신청하지 않았습니다.' : '카카오 기본 배송지를 하나 등록해야 합니다.', true);
    }
    // 성공 응답의 본문 형식은 알 수 없어, 공고의 신청 여부로 확정합니다.
    const applied = await this.appliedNow(plan.eventId);
    if (applied === true) return { confirmedAt: new Date().toISOString() };
    if (applied === false && response.status === 401) throw loginExpired();
    if (applied === false && response.status >= 400 && response.status < 500) {
      throw notSubmitted('apply-rejected', `카카오 선물하기가 신청을 받지 않았습니다${response.message ? `: ${clipMessage(response.message)}` : ` (HTTP ${response.status})`}`);
    }
    throw new BotError('uncertain', '카카오 선물하기 신청 결과를 확인하지 못했습니다.');
  }
}
