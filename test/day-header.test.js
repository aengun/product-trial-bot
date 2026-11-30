import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlackApprovalController, dayPayload, seoulDay } from '../src/slack-control.js';
import { PLATFORMS } from '../src/platforms.js';

const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', SLACK_CHANNEL_ID: 'CTEST', SLACK_APPROVER_USER_ID: 'UTEST' };
const campaign = (id = '123') => ({ id, title: '검정 셔츠', url: `https://www.musinsa.com/preuser/events/${id}`, endDate: '2026-11-20' });
const plan = { status: 'planned', productUniqueId: '100', productName: '셔츠', optionNo: 1, selectedSize: 'M', steps: ['검정', 'M'] };
// 2026-11-14 08:00 KST (토)
const MORNING = Date.parse('2026-11-14T08:00:00+09:00');

function fixture(start = MORNING) {
  const posts = [];
  let clock = start;
  const app = { client: {
    auth: { async test() { return { ok: true, team_id: 'TTEST' }; } },
    chat: { async postMessage(payload) { posts.push(payload); return { ok: true, channel: 'CTEST', ts: `1700000000.${String(posts.length).padStart(6, '0')}` }; },
      async update() { return { ok: true }; } },
  }, event() {}, action() {}, error() {}, async start() {}, async stop() {} };
  return { posts, appFactory: () => app, now: () => clock, wait: async ms => { clock += ms; }, advance: ms => { clock += ms; } };
}

async function controllerFor(t, f, dir, options = {}) {
  dir ??= await mkdtemp(join(tmpdir(), 'day-header-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new SlackApprovalController(dir, { env, appFactory: f.appFactory, now: f.now, wait: f.wait, log: () => {}, dailyHeader: true, ...options });
  await controller.start(); t.after(() => controller.stop());
  return { controller, dir };
}

const headerText = payload => payload.blocks?.[0]?.type === 'header' ? payload.blocks[0].text.text : undefined;

test('한국 날짜는 시간대 경계에서도 서울 기준으로 계산한다', () => {
  assert.deepEqual(seoulDay(Date.parse('2026-11-13T15:30:00Z')), { key: '2026-11-14', label: '11월 14일 (토)' });
  assert.equal(seoulDay(Date.parse('2026-11-13T14:59:59Z')).key, '2026-11-13');
});

test('그날 첫 승인 알림 앞에만 날짜 머리글을 한 번 보낸다', async t => {
  const f = fixture();
  const { controller } = await controllerFor(t, f);
  controller.beginCycle();
  await controller.check(campaign('1'), plan);
  await controller.check(campaign('2'), plan);
  assert.equal(f.posts.length, 3);
  assert.equal(headerText(f.posts[0]), '📅 11월 14일 (토) · 무신사 체험단');
  assert.match(f.posts[1].text, /체험단 #1/);
  assert.match(f.posts[2].text, /체험단 #2/);
  assert.equal(await controller.finishCycle({ scanned: 10 }), false, '새 알림이 있으면 없음 알림을 보내지 않는다');
  assert.equal(f.posts.length, 3);
});

test('보낼 새 공고가 없으면 날짜 머리글과 함께 없음을 알리고, 같은 날 다시 비면 머리글 없이 알린다', async t => {
  const f = fixture();
  const { controller } = await controllerFor(t, f, undefined, { platform: PLATFORMS['29cm'] });
  controller.beginCycle();
  assert.equal(await controller.finishCycle({ scanned: 48 }), true);
  assert.equal(headerText(f.posts[0]), '📅 11월 14일 (토) · 29CM 체험단');
  assert.equal(f.posts[0].blocks[1].text.text, '오늘은 새로 보낼 공고가 없습니다. (모집 중 공고 48건 확인)');
  controller.beginCycle();
  await controller.finishCycle({ scanned: 48 });
  assert.equal(f.posts[1].blocks, undefined);
  assert.equal(f.posts[1].text, '29CM 체험단 · 추가로 보낼 새 공고가 없습니다. (모집 중 공고 48건 확인)');
});

test('재시작해도 같은 날 머리글을 다시 보내지 않고, 다음 날에는 새로 보낸다', async t => {
  const f = fixture();
  const { controller, dir } = await controllerFor(t, f);
  controller.beginCycle();
  await controller.check(campaign('1'), plan);
  assert.equal(f.posts.filter(headerText).filter(p => p.text.startsWith('📅')).length, 1);

  const g = fixture(MORNING + 60 * 60 * 1000);
  const { controller: restarted } = await controllerFor(t, g, dir);
  restarted.beginCycle();
  await restarted.check(campaign('2'), plan);
  assert.equal(g.posts.length, 1, '같은 날 재시작하면 머리글 없이 승인 알림만');
  assert.match(g.posts[0].text, /체험단 #2/);

  g.advance(24 * 60 * 60 * 1000);
  restarted.beginCycle();
  await restarted.check(campaign('3'), plan);
  assert.equal(headerText(g.posts[1]), '📅 11월 15일 (일) · 무신사 체험단');
  assert.match(g.posts[2].text, /체험단 #3/);
});

test('dailyHeader를 켜지 않으면 기존처럼 승인 알림만 보낸다', async t => {
  const f = fixture();
  const { controller } = await controllerFor(t, f, undefined, { dailyHeader: false });
  controller.beginCycle();
  await controller.check(campaign('1'), plan);
  assert.equal(await controller.finishCycle({ scanned: 1 }), false);
  assert.equal(f.posts.length, 1);
});

test('날짜 머리글 내용은 사용자 입력 없이 고정 형식이다', () => {
  const payload = dayPayload({ channelId: 'CTEST', day: { key: '2026-11-14', label: '11월 14일 (토)' } });
  assert.equal(payload.channel, 'CTEST');
  assert.equal(payload.text, '📅 11월 14일 (토) · 무신사 체험단');
  assert.equal(payload.blocks.length, 1);
});
