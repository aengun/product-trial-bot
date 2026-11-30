import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig, CONSENTS } from '../src/config.js';
import { PLATFORMS, platformFor } from '../src/platforms.js';
import { KakaoGiftClient, optionChoices, categoryInfo, exclusionReason, endDateFrom } from '../src/sites/kakao.js';
import { SlackApprovalController } from '../src/slack-control.js';
import { StateStore } from '../src/store.js';
import { runCycle } from '../src/runner.js';

const example = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'));
const config = { ...validateConfig({ ...example, acceptedConsentIds: Object.keys(CONSENTS) }), actionDelayMs: 1, timeoutMs: 1000 };
const env = { SLACK_BOT_TOKEN: 'xoxb-kakao', SLACK_APP_TOKEN: 'xapp-kakao', SLACK_CHANNEL_ID: 'CTEST', SLACK_APPROVER_USER_ID: 'UTEST' };
const ID = '6af68ebe6cfe6bc0b1cca079', ID2 = '6af6b4a46cfe6bc0b1cca07b', WOMEN = '6af6b4a46cfe6bc0b1cca0ff';
const DAY = 24 * 60 * 60 * 1000;
const ORIGIN = 'https://gift.kakao.com';

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kakao-bot-test-'));
  t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}

/** 사이트 탭 안에서 도는 함수를 그대로 실행합니다. document·location·fetch만 가짜 서버로 바꿉니다. */
function installPage(t, route) {
  const saved = { document: globalThis.document, location: globalThis.location, fetch: globalThis.fetch };
  const calls = [];
  globalThis.document = { cookie: '', querySelector: () => null, body: { innerText: '' } };
  globalThis.location = { href: `${ORIGIN}/page/33325` };
  globalThis.fetch = async (url, options = {}) => {
    const call = { url: String(url), method: options.method ?? 'GET', headers: { ...(options.headers ?? {}) },
      body: options.body === undefined ? undefined : JSON.parse(options.body) };
    calls.push(call);
    const [status, json] = await route(new URL(url), call);
    if (status === 0) throw new TypeError('Failed to fetch');
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  };
  t.after(() => Object.assign(globalThis, saved));
  const tab = {
    async goto(url) { globalThis.location = { href: url }; return 200; },
    async evaluate(fn, arg) { return JSON.parse(JSON.stringify((await fn(arg)) ?? null)); },
    async url() { return globalThis.location.href; },
  };
  return { tab, calls };
}

const views = (l, m) => [{ displaySpace: 'BASIC', ldisplayCategoryName: l, mdisplayCategoryName: m, representative: true }];
const listItem = (campaignId, title, cat = views('패션', '남성의류'), extra = {}) => ({ campaignId, campaignTitle: title,
  brand: { id: 1, name: '누아트스튜디오' }, productId: 14386175, displayCategoryViews: cat, remainingDays: 7,
  recruitmentCount: 10, applicationCount: 3000, ...extra });
const detailOf = (id = ID, extra = {}) => ({ campaignId: id, campaignTitle: '[선물추천] 아르보 헨리넥 니트_6colors', productId: 14386175,
  itemType: 'Shipping', options: [{ id: 1272833516, value: '오트밀 / L' }, { id: 1272833517, value: '오트밀 / XL' }],
  campaignStatus: 'IN_PROGRESS', recruitStartAt: new Date(Date.now() - DAY).toISOString(), recruitEndAt: new Date(Date.now() + DAY).toISOString(),
  applied: false, wishable: true, brand: { id: 1, name: '누아트스튜디오' }, displayCategoryViews: views('패션', '남성의류'), ...extra });
const address = (extra = {}) => ({ addressId: 7001, receiverName: '홍길동', address1: '서울 성동구 아차산로13길 11', address2: '1층',
  receiverMobileNumber: '010-0000-0000', isDefault: true, isInvalid: false, ...extra });

function kakaoRoute({ pages = [], details = {}, loggedIn = true, wish = { wished: true, wishCount: 1, visibleTo: 'others' }, addresses = [address()], apply } = {}) {
  return async (url, call) => {
    const path = url.pathname;
    if (path === '/a/partner-trial/api/v1/trial-campaigns') {
      const page = Number(url.searchParams.get('page'));
      return [200, { contents: pages[page] ?? [], page, size: 50, totalCount: pages.flat().length, isLast: page >= pages.length - 1 }];
    }
    if (path === '/a/partner-trial/api/v1/trial-campaigns/apply' && call.method === 'GET') return loggedIn ? [200, { contents: [], totalCount: 0, isLast: true }] : [401, { errorName: 'auth_required' }];
    if (path === '/a/partner-trial/api/v1/trial-campaigns/apply' && call.method === 'POST') return apply(call);
    const detail = /^\/a\/partner-trial\/api\/v1\/trial-campaigns\/([0-9a-f]{24})$/.exec(path);
    if (detail) {
      if (!loggedIn) return [401, { errorMessage: 'AUTH_REQUIRED', errorName: 'auth_required' }];
      const value = details[detail[1]];
      return value ? [200, typeof value === 'function' ? value() : value] : [404, {}];
    }
    if (/^\/a\/product-detail\/v1\/items\/\d+\/wishes\/wish$/.test(path)) return [200, typeof wish === 'function' ? wish() : wish];
    if (path === '/a/gift-order/v2/delivery/userlist') return [200, { shoppingAddressList: typeof addresses === 'function' ? addresses() : addresses, addressTermsAgree: true }];
    return [404, {}];
  };
}

test('카카오 플랫폼은 24자리 공고 번호와 선물하기 체험단 주소만 허용한다', async t => {
  const kakao = platformFor('kakao');
  assert.equal(kakao.dataDir, '.bot/kakao');
  assert.equal(kakao.envFile, '.env.kakao');
  assert.equal(kakao.idPattern.test(ID), true);
  assert.equal(kakao.idPattern.test('../x'), false);
  assert.equal(kakao.link(`${ORIGIN}/giftbox/trial-campaign/${ID}`), `${ORIGIN}/giftbox/trial-campaign/${ID}`);
  assert.equal(kakao.link(`${ORIGIN}/product/14386175`), `${ORIGIN}/product/14386175`);
  assert.equal(kakao.link(`${ORIGIN}/product/abc`), `${ORIGIN}/giftbox/trial-campaign`);
  assert.equal(kakao.link('https://evil.example/giftbox/trial-campaign'), `${ORIGIN}/giftbox/trial-campaign`);
  const store = await new StateStore(await temporary(t)).load();
  await store.set(ID, { status: 'submitted' });
  assert.equal(store.blocks(ID), true);
  await assert.rejects(store.set('6af68ebe6cfe6bc0b1cca07/', { status: 'submitted' }), /번호/);
});

test('카카오 옵션은 옵션 번호마다 선택지를 만들고 "색 / 사이즈"를 단계로 나누며, 옵션 없는 상품은 기본 구성 하나다', () => {
  const choices = optionChoices(detailOf());
  assert.deepEqual(choices.map(c => [c.optionNo, c.steps, c.selectedSize]), [[1272833516, ['오트밀', 'L'], 'L'], [1272833517, ['오트밀', 'XL'], 'XL']]);
  assert.deepEqual(optionChoices(detailOf(ID, { options: [] })).map(c => [c.optionNo, c.steps]), [[14386175, ['NONE']]]);
});

test('카카오 카테고리로 여성 전용·키즈를 거르고 남성·공용·생활은 남긴다', () => {
  assert.equal(categoryInfo(views('패션', '여성의류')).womenOnly, true);
  assert.equal(categoryInfo(views('패션', '남성의류')).womenOnly, false);
  assert.equal(categoryInfo(views('출산·유아동', '장난감')).kids, true);
  assert.equal(categoryInfo(views('뷰티', '스킨케어')).beauty, true);
  assert.equal(exclusionReason({ title: '니트', brand: '' }, views('패션', '여성의류'), config), '여성 상품 제외');
  assert.equal(exclusionReason({ title: '피아노', brand: '' }, views('출산·유아동', '장난감'), config), '키즈 제외');
  assert.equal(exclusionReason({ title: '멀티쿠커', brand: '' }, views('디지털·가전', '주방가전'), config), null);
  assert.equal(exclusionReason({ title: '여성 니트', brand: '' }, views('패션', '남성의류'), config), '제외 키워드');
});

test('남은 일수로 한국 날짜 마감일을 계산한다', () => {
  const now = Date.parse('2026-11-16T10:00:00+09:00');
  assert.equal(endDateFrom(7, now), '2026-11-23');
  assert.equal(endDateFrom(0, now), '2026-11-16');
  assert.equal(endDateFrom(-1, now), undefined);
});

test('카카오 목록은 모든 페이지를 읽고 여성·키즈 공고는 상세 전에 거른다', async t => {
  const { tab, calls } = installPage(t, kakaoRoute({ pages: [
    [listItem(ID, '아르보 헨리넥 니트'), listItem(WOMEN, '여성 블라우스', views('패션', '여성의류'))],
    [listItem(ID2, '단미 멀티쿠커', views('디지털·가전', '주방가전'), { remainingDays: 0 })],
  ] }));
  const client = new KakaoGiftClient(tab, config);
  const { campaigns, complete } = await client.scan();
  assert.equal(complete, true);
  assert.deepEqual(campaigns.map(c => c.id), [ID, ID2]);
  assert.equal(campaigns[0].url, `${ORIGIN}/product/14386175`, '로그인 없이 열리는 상품 상세 링크');
  assert.match(campaigns[1].endDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(calls.filter(c => /trial-campaigns\/[0-9a-f]{24}$/.test(new URL(c.url).pathname)).length, 0, '목록 단계에서는 상세를 읽지 않는다');
});

test('카카오 계획: 옵션 선택 전에는 승인 요청, 고른 옵션만 신청 계획, 이미 신청·여성 전용은 건너뛴다', async t => {
  const { tab } = installPage(t, kakaoRoute({ details: { [ID]: detailOf(), [ID2]: detailOf(ID2, { applied: true }),
    [WOMEN]: detailOf(WOMEN, { displayCategoryViews: views('패션', '여성의류') }) } }));
  const client = new KakaoGiftClient(tab, config);
  const campaign = { id: ID, brand: '누아트스튜디오', title: '아르보 니트', url: `${ORIGIN}/giftbox/trial-campaign/${ID}` };
  const review = await client.plan(campaign);
  assert.equal(review.status, 'needs-size-review');
  assert.equal(review.category, '패션 > 남성의류');
  assert.equal(review.wishRequired, true);
  assert.match(review.reason, /위시 친구 공개/);
  assert.deepEqual(review.review.recommendation, { productUniqueId: '14386175', sizes: ['L'] }, '프로필 사이즈 L을 추천한다');
  const planned = await client.plan(campaign, { productUniqueId: '14386175', optionNo: 1272833516 });
  assert.deepEqual([planned.status, planned.optionNo, planned.steps], ['planned', 1272833516, ['오트밀', 'L']]);
  assert.equal((await client.plan(campaign, { productUniqueId: '14386175', optionNo: 999 })).status, 'needs-size-review');
  assert.equal((await client.plan({ ...campaign, id: ID2 })).status, 'already-applied');
  assert.equal((await client.plan({ ...campaign, id: WOMEN })).reason, '여성 상품 제외');
});

test('카카오 신청은 공고·상품·옵션과 기본 배송지 번호만 보내고 주소·연락처는 결과에 남기지 않는다', async t => {
  let applied = false;
  const { tab, calls } = installPage(t, kakaoRoute({
    details: { [ID]: () => detailOf(ID, { applied }) },
    addresses: [address({ addressId: 1, isDefault: false, receiverName: '다른 사람' }), address()],
    apply: async () => { applied = true; return [200, {}]; } }));
  const client = new KakaoGiftClient(tab, config);
  const plan = await client.plan({ id: ID, brand: '', title: '니트' }, { productUniqueId: '14386175', optionNo: 1272833516 });
  await client.prepare(plan);
  const receipt = await client.submit(plan);
  const post = calls.find(call => call.method === 'POST');
  assert.equal(post.url, `${ORIGIN}/a/partner-trial/api/v1/trial-campaigns/apply`);
  assert.deepEqual(post.body, { campaignId: ID, productId: 14386175, optionId: 1272833516,
    deliveryAddress: { addressId: 7001, deliveryRequestMessageName: 'NONE', deliveryRequestSelfMessage: '', isDefault: true } });
  assert.deepEqual(Object.keys(receipt), ['confirmedAt']);
  assert.doesNotMatch(JSON.stringify(receipt), /홍길동|010|아차산/);
  await assert.rejects(client.submit(plan), /신청 준비/, '같은 준비로 두 번 제출하지 않는다');
});

test('카카오 옵션 없는 교환권은 배송지·옵션 없이 신청한다', async t => {
  let applied = false;
  const { tab, calls } = installPage(t, kakaoRoute({ details: { [ID]: () => detailOf(ID, { options: [], itemType: 'Coupon', wishable: false, applied }) },
    apply: async () => { applied = true; return [200, {}]; } }));
  const client = new KakaoGiftClient(tab, config);
  const plan = await client.plan({ id: ID, brand: '', title: '쿠폰' }, { productUniqueId: '14386175', optionNo: 14386175 });
  await client.prepare(plan); await client.submit(plan);
  assert.deepEqual(calls.find(call => call.method === 'POST').body, { campaignId: ID, productId: 14386175 });
  assert.equal(calls.some(call => call.url.includes('/delivery/userlist')), false);
});

test('카카오 위시 친구 공개·로그인·기본 배송지가 없으면 신청 요청을 보내지 않는다', async t => {
  const posts = calls => calls.filter(call => call.method === 'POST').length;
  const decision = { productUniqueId: '14386175', optionNo: 1272833516 };
  const noWish = installPage(t, kakaoRoute({ details: { [ID]: detailOf() }, wish: { wished: false, wishCount: 0 } }));
  let client = new KakaoGiftClient(noWish.tab, config);
  let plan = await client.plan({ id: ID, brand: '', title: '니트' }, decision);
  await assert.rejects(client.prepare(plan), error => error.code === 'wish-required' && !error.fatal);
  assert.equal(posts(noWish.calls), 0);

  const secretWish = installPage(t, kakaoRoute({ details: { [ID]: detailOf() }, wish: { wished: true, wishCount: 1, visibleTo: 'me' } }));
  client = new KakaoGiftClient(secretWish.tab, config);
  await assert.rejects(client.prepare(plan), error => error.code === 'wish-required', '나만 보기 위시는 조건을 채우지 못한다');

  const loggedOut = installPage(t, kakaoRoute({ details: { [ID]: detailOf() }, loggedIn: false }));
  client = new KakaoGiftClient(loggedOut.tab, config);
  await assert.rejects(client.prepare(plan), error => error.code === 'login-required' && error.fatal);

  const noAddress = installPage(t, kakaoRoute({ details: { [ID]: detailOf() }, addresses: [address({ isDefault: false })] }));
  client = new KakaoGiftClient(noAddress.tab, config);
  await assert.rejects(client.prepare(plan), error => error.code === 'address-required' && error.fatal);
  assert.equal(posts([...noWish.calls, ...secretWish.calls, ...loggedOut.calls, ...noAddress.calls]), 0);
});

test('카카오가 신청을 거절하면 미신청으로 구분하고, 응답이 끊기면 결과 불확실로 남긴다', async t => {
  let mode = 'reject';
  const { tab } = installPage(t, kakaoRoute({ details: { [ID]: detailOf() },
    apply: async () => mode === 'reject' ? [400, { errorMessage: '신청 기간이 아닙니다.', errorName: 'invalid_period' }] : [0] }));
  const client = new KakaoGiftClient(tab, config);
  const plan = await client.plan({ id: ID, brand: '', title: '니트' }, { productUniqueId: '14386175', optionNo: 1272833516 });
  await client.prepare(plan);
  await assert.rejects(client.submit(plan), error => error.notSubmitted === true && error.code === 'apply-rejected' && /신청 기간이 아닙니다/.test(error.message));
  mode = 'network';
  await client.prepare(plan);
  await assert.rejects(client.submit(plan), error => error.code === 'uncertain' && !error.notSubmitted);
});

test('카카오 봇: 전용 채널에 승인 알림 → 옵션 버튼 → 신청 완료를 스레드에 남긴다', async t => {
  const dir = await temporary(t);
  let applied = false;
  const { tab } = installPage(t, kakaoRoute({ pages: [[listItem(ID, '아르보 헨리넥 니트')]],
    details: { [ID]: () => detailOf(ID, { applied }) }, apply: async () => { applied = true; return [200, {}]; } }));
  const events = {}, posts = [], updates = [];
  let clock = Date.now();
  const app = { client: {
    auth: { async test() { return { ok: true, team_id: 'TTEST' }; } },
    chat: { async postMessage(p) { posts.push(p); return { ok: true, channel: 'CTEST', ts: `1700000000.${String(posts.length).padStart(6, '0')}` }; },
      async update(p) { updates.push(p); return { ok: true }; } },
  }, event(name, fn) { events[name] = fn; }, action(pattern, fn) { events.action = fn; }, error() {}, async start() {}, async stop() {} };
  const controller = new SlackApprovalController(dir, { env, appFactory: () => app, now: () => clock, wait: async ms => { clock += ms; }, log: () => {}, platform: PLATFORMS.kakao });
  await controller.start(); t.after(() => controller.stop());
  const store = await new StateStore(dir).load();
  const client = new KakaoGiftClient(tab, config);
  controller.beginCycle();
  const first = await runCycle({ client, store, config, submit: true, approvalGate: controller });
  assert.equal(first.results[0].status, 'approval-pending');
  assert.match(posts[0].text, /카카오 선물하기 체험단/);
  assert.match(posts[0].blocks[1].text.text, /위시 "친구 공개"로 담아 두세요/, '위시 조건을 알림에 표시한다');
  assert.ok(posts[0].blocks.some(b => b.text?.text === `<${ORIGIN}/product/14386175|상품 보기>`), '상품 상세 링크를 보낸다');
  const buttons = posts[0].blocks.flatMap(block => block.elements ?? []).filter(b => b.action_id?.startsWith('musinsa_choose_'));
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].style, 'primary', 'L은 프로필 추천 사이즈라 초록 버튼');
  await events.action({ ack: async () => {}, action: { ...buttons[0], type: 'button', action_ts: '1700000100.000001' },
    body: { type: 'block_actions', user: { id: 'UTEST' }, team: { id: 'TTEST' }, channel: { id: 'CTEST' }, message: { ts: '1700000000.000001' } } });
  const second = await runCycle({ client, store, config, submit: true, approvalGate: controller, approvedOnly: true });
  assert.equal(second.results[0].status, 'submitted');
  assert.equal(store.blocks(ID), true);
  assert.ok(posts.some(p => p.thread_ts && /신청 완료/.test(p.text)));
});
