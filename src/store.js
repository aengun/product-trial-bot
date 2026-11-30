import { mkdir, readFile, writeFile, rename, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalize } from './filters.js';

/** 무신사·4910은 숫자, 29CM는 PE_로 시작하는 공고 키, 카카오 선물하기는 24자리 16진수를 씁니다. 경로 문자는 허용하지 않습니다. */
const CAMPAIGN_ID = /^(?:\d+|PE_[A-Za-z0-9]{8,64}|[0-9a-f]{24})$/;

export const BLOCKING_STATUSES = new Set(['submitted', 'already-applied', 'submitting', 'uncertain']);

export class StateStore {
  constructor(directory) {
    this.directory = directory;
    this.file = join(directory, 'state.json');
    this.data = { version: 1, campaigns: {} };
  }
  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.version !== 1 || !data.campaigns || typeof data.campaigns !== 'object' || Array.isArray(data.campaigns)) {
        throw new Error('지원하지 않는 신청 기록 형식입니다.');
      }
      for (const [id, entry] of Object.entries(data.campaigns)) {
        if (!CAMPAIGN_ID.test(id) || !entry || typeof entry.status !== 'string') throw new Error('신청 기록이 손상되었습니다.');
      }
      this.data = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`신청 기록을 읽을 수 없어 실행을 중단합니다: ${error.message}`);
    }
    return this;
  }
  get(id) { return this.data.campaigns[String(id)]; }
  blocks(id) { return BLOCKING_STATUSES.has(this.get(id)?.status); }
  async getSizeDecision(id) {
    if (!CAMPAIGN_ID.test(String(id))) throw new Error('올바르지 않은 체험단 번호입니다.');
    try {
      const decision = JSON.parse(await readFile(join(this.directory, 'size-decisions', `${id}.json`), 'utf8'));
      if (decision.campaignId !== String(id) || typeof decision.size !== 'string' || !decision.size.trim()
        || !/^\d+$/.test(decision.productUniqueId)) throw new Error('사이즈 선택 기록 형식을 확인하세요.');
      return decision;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async chooseSize(id, size) {
    const entry = this.get(id);
    if (entry?.status !== 'needs-size-review') throw new Error('사이즈 확인 대기 중인 체험단만 선택할 수 있습니다.');
    const matches = entry.review?.availableSizes?.filter(x => normalize(x) === normalize(size)) ?? [];
    if (matches.length !== 1) throw new Error(`사이즈를 정확히 입력하세요. 선택 가능: ${entry.review?.availableSizes?.join(', ') || '옵션명 확인 필요'}`);
    const directory = join(this.directory, 'size-decisions');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${id}.json`), temp = `${path}.${randomUUID()}.tmp`;
    const decision = { campaignId: String(id), productUniqueId: entry.review.productUniqueId,
      size: matches[0], chosenAt: new Date().toISOString() };
    await writeFile(temp, JSON.stringify(decision, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
    return decision;
  }
  async set(id, entry) {
    if (!CAMPAIGN_ID.test(String(id))) throw new Error('올바르지 않은 체험단 번호입니다.');
    const next = {
      ...this.data,
      campaigns: { ...this.data.campaigns, [String(id)]: { ...entry, updatedAt: new Date().toISOString() } },
    };
    const temp = `${this.file}.${randomUUID()}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(next, null, 2) + '\n', 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, this.file);
    this.data = next;
  }
  async report(value) {
    await writeFile(join(this.directory, 'last-run.json'), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  }
}

/** 권한 문제로 확인하지 못한 프로세스는 살아 있다고 봅니다. */
function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error; };

/**
 * Orca 재시작·폴더 이름 변경처럼 봇이 잠금을 지우지 못하고 끝난 경우, 적힌 프로세스가 없을 때만 잠금을 지웁니다.
 * 내용을 읽지 못하거나 프로세스가 살아 있으면 그대로 둡니다.
 */
async function removeStaleLock(path) {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return true;
  let pid;
  try { pid = JSON.parse(text).pid; } catch { return false; }
  if (!Number.isSafeInteger(pid) || pid <= 0 || processAlive(pid)) return false;
  // 확인하는 사이 다른 봇이 잠금을 새로 만들었으면 지우지 않습니다.
  if (await readFile(path, 'utf8').catch(() => null) !== text) return false;
  await unlink(path).catch(ignoreMissing);
  return true;
}

export async function acquireLock(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'run.lock');
  let handle;
  for (let attempt = 0; !handle; attempt++) {
    try { handle = await open(path, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt > 0 || !(await removeStaleLock(path))) {
        throw new Error(`다른 봇이 실행 중입니다. 켜 둔 봇이 없는데 이 메시지가 나오면 프로세스 종료를 확인한 뒤 ${path}을 삭제하세요.`);
      }
    }
  }
  try { await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); }
  catch (error) { await handle.close(); await unlink(path); throw error; }
  // 실행 중에 프로젝트 폴더 이름이 바뀌면 처음 경로에는 잠금이 없습니다. 새 경로에 남은 잠금은 다음 실행에서 지웁니다.
  return async () => { await handle.close(); await unlink(path).catch(ignoreMissing); };
}
