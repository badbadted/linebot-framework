/**
 * 推播記帳與上限測試（假 LINE，不連網）
 * 執行：node tests/test-push-guard.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabaseProvider } from '../src/core/database.js';
import { attachPushGuard, callerOf, taipeiDay } from '../src/core/push-guard.js';

let pass = 0;
const test = async (name, fn) => { await fn(); pass++; console.log(`✓ ${name}`); };

const NOON = Date.parse('2026-12-02T12:00:00+08:00');
function lab({ quota = { limit: 200, used: 10 }, members = { C_BIG: 29, C_SMALL: 3 }, fail = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'push-guard-'));
  const db = createDatabaseProvider(dir).getDatabase('_system');
  const sent = [];
  let t = NOON;
  const api = {
    push: async (to, m) => { if (fail) throw new Error('LINE push failed: 500 boom'); sent.push({ to, m }); },
    multicast: async (ids, m) => { sent.push({ to: ids, m }); },
    getGroupMemberCount: async (id) => members[id] ?? null,
    getQuota: async () => ({ ...quota }),
  };
  attachPushGuard(api, { db, now: () => t, isAdminTarget: (to) => to === 'UADMIN' });
  return { api, db, sent, advance: (ms) => { t += ms; }, rows: () => db.all('SELECT * FROM push_log ORDER BY id') };
}

await test('記帳：成功推播記來源、扣幾則；只存管理員私訊的前 30 字', async () => {
  const { api, rows } = lab();
  await api.push('UADMIN', '早安！今天有三件事要做', { source: 'test:a' });
  await api.push('U_OTHER', '私人內容不要存', { source: 'test:b' });
  const r = rows();
  assert.equal(r.length, 2);
  assert.deepEqual([r[0].source, r[0].cost, r[0].ok, r[0].kind, r[0].preview], ['test:a', 1, 1, 'user', '早安！今天有三件事要做']);
  assert.equal(r[1].preview, null);
  assert.equal(r[0].day, '2026-12-02');
});

await test('來源沒給：從呼叫堆疊抓檔案:行號', async () => {
  const { api, rows } = lab();
  await api.push('U1', 'hi');
  assert.match(rows()[0].source, /^tests\/test-push-guard\.mjs:\d+$/);
  assert.equal(callerOf('Error\n    at push (file:///x/src/core/push-guard.js:10:3)\n    at f (file:///Users/a/linebot-framework/plugins/niujiu/index.js:455:20)'), 'plugins/niujiu/index.js:455');
});

await test('群組推播：人數超過上限擋下（不送出、記成 blocked）；allowGroup 放行並照人數扣', async () => {
  const { api, sent, rows } = lab();
  await assert.rejects(api.push('C_BIG', '明天活動'), /群組推播會扣 29 則/);
  assert.equal(sent.length, 0);
  assert.match(rows()[0].error, /^blocked/);
  await api.push('C_SMALL', '小群可以');                                    // 3 人 ≤ 5
  await api.push('C_BIG', '確認過要推', { allowGroup: true });
  assert.equal(sent.length, 2);
  assert.deepEqual(rows().filter(r => r.ok).map(r => r.cost), [3, 29]);
});

await test('群組人數查不到：當大群，擋', async () => {
  const { api, sent } = lab();
  await assert.rejects(api.push('C_UNKNOWN', 'x'), /會扣 30 則/);
  assert.equal(sent.length, 0);
});

await test('每日上限：超過只放行 critical；隔天重算', async () => {
  process.env.PUSH_DAILY_MAX = '3';
  try {
    const { api, sent, advance } = lab();
    for (let i = 0; i < 3; i++) await api.push('U1', `第${i}則`);
    await assert.rejects(api.push('U1', '第4則'), /今天已推 3 則/);
    await api.push('U1', '額度警示', { priority: 'critical' });
    assert.equal(sent.length, 4);
    advance(86400_000);
    await api.push('U1', '隔天');
    assert.equal(sent.length, 5);
  } finally { delete process.env.PUSH_DAILY_MAX; }
});

await test('月底保留：剩不到 20 則只放行 critical', async () => {
  const { api, sent } = lab({ quota: { limit: 200, used: 181 } });
  await assert.rejects(api.push('U1', '一般通知'), /本月只剩 19 則/);
  await api.push('U1', '重要', { priority: 'critical' });
  assert.equal(sent.length, 1);
});

await test('LINE 回錯：照樣丟出，記成失敗（不算進今天用量）', async () => {
  const { api, rows } = lab({ fail: true });
  await assert.rejects(api.push('U1', 'x', { source: 'test:fail' }), /500 boom/);
  const r = rows()[0];
  assert.equal(r.ok, 0);
  assert.match(r.error, /500 boom/);
});

await test('multicast：依人數扣、記帳', async () => {
  const { api, rows } = lab();
  await api.multicast(['U1', 'U2', 'U3'], 'hi', { source: 'test:mc' });
  assert.deepEqual([rows()[0].kind, rows()[0].cost], ['multicast', 3]);
});

await test('彙總：依來源加總，擋下與失敗分開算', async () => {
  const { api } = lab();
  await api.push('U1', 'a', { source: 'luna:health' });
  await api.push('U1', 'b', { source: 'luna:health' });
  await api.push('C_SMALL', 'c', { source: 'niujiu' });
  await api.push('C_BIG', 'd', { source: 'niujiu' }).catch(() => {});
  const s = api.pushSummary(7);
  assert.deepEqual(s.map(r => [r.source, r.used, r.blocked]), [['niujiu', 3, 1], ['luna:health', 2, 0]]);
});

await test('包兩次不會重複記帳', async () => {
  const { api, rows } = lab();
  attachPushGuard(api, {});
  await api.push('U1', 'x');
  assert.equal(rows().length, 1);
});

assert.equal(taipeiDay(Date.parse('2026-12-01T16:30:00Z')), '2026-12-02'); // UTC 16:30 = 台灣隔天 00:30
console.log(`\n${pass} passed`);
