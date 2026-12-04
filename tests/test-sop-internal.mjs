/**
 * 小帥主對話查公司文件（POST /x/sop/ask）測試：
 *  - 門檻：只收本機、擋代理標頭、Host、自訂標頭、JSON
 *  - 身分：電腦前中鍵（via=pc）與管理員 LINE 私訊放行；群組、非管理員、未知來源一律拒絕且不查不叫模型
 *  - 額度：小帥合計每日上限，不跟群組額度互吃；lunaEnabled=false 關掉
 *  - 真的起一個 express 打一次：有標頭 200、沒標頭 404
 */
import Database from 'better-sqlite3';
import express from 'express';
import { readFileSync, writeFileSync, existsSync, rmSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import plugin, { handleInternalAsk, handleAsk, _setStateForTest } from '../plugins/sop/index.js';
import { checkInternalRequest } from '../plugins/sop/internal.js';
import { NOT_FOUND_TEXT } from '../plugins/sop/answer.js';

let fails = 0;
function check(name, ok) {
  console.log(`${ok ? '✓' : '✗'} ${name}`);
  if (!ok) fails++;
}

// ── 門檻 ──
const PORT = 3100;
const req = (over = {}, headers = {}) => ({
  socket: { remoteAddress: '127.0.0.1', ...over },
  headers: { host: `127.0.0.1:${PORT}`, 'x-sop-internal': 'luna', 'content-type': 'application/json', ...headers },
});
check('本機＋標頭＋JSON 放行', checkInternalRequest(req(), PORT) === null);
check('localhost Host 放行', checkInternalRequest(req({}, { host: `localhost:${PORT}` }), PORT) === null);
check('IPv6 本機放行', checkInternalRequest(req({ remoteAddress: '::ffff:127.0.0.1' }), PORT) === null);
check('區網 IP 擋', checkInternalRequest(req({ remoteAddress: '192.168.0.113' }), PORT) === 'not loopback');
check('帶 cf-connecting-ip 擋（Cloudflare 通道進來也是 127.0.0.1）', checkInternalRequest(req({}, { 'cf-connecting-ip': '1.2.3.4' }), PORT) !== null);
check('帶 cf-ray 擋', checkInternalRequest(req({}, { 'cf-ray': 'abc' }), PORT) !== null);
check('帶 x-forwarded-for 擋', checkInternalRequest(req({}, { 'x-forwarded-for': '1.2.3.4' }), PORT) !== null);
check('錯 Host 擋（DNS rebinding）', checkInternalRequest(req({}, { host: `evil.example:${PORT}` }), PORT) === 'bad host');
check('缺 X-Sop-Internal 擋', checkInternalRequest(req({}, { 'x-sop-internal': undefined }), PORT) === 'missing header');
check('非 JSON 擋', checkInternalRequest(req({}, { 'content-type': 'text/plain' }), PORT) === 'not json');

// ── 流程（假 db、假檢索、假模型）──
const raw = new Database(':memory:');
const db = {
  run: (sql, ...a) => raw.prepare(sql).run(...a),
  get: (sql, ...a) => raw.prepare(sql).get(...a),
  all: (sql, ...a) => raw.prepare(sql).all(...a),
  exec: sql => raw.exec(sql),
};
const ADMIN = 'U' + 'a'.repeat(32);
const OTHER = 'U' + 'b'.repeat(32);
await plugin.init({ db, providers: {}, lineApi: {}, isAdmin: u => u === ADMIN });

const hit = (id, content) => ({
  id, cosine: 0.7, content,
  header: { title: '測試部-發展基準作業程序', docName: '發展基準作業程序', version: 'V8.0', date: '115/08/03', isIndex: false },
});
let searchCalls = 0;
let llmCalls = 0;
let searchResult = { status: 'ok', hits: [hit(1, '至 Gitea 上 TAG')], topCosine: 0.7 };
let llmImpl = async () => '至 Gitea 上 TAG [1]';
_setStateForTest({
  llm: { generate: async (...a) => { llmCalls++; return llmImpl(...a); } },
  retriever: {
    maybeReload() {}, size: 1, meta: { exported_at: 'v1', count: '1' }, disabledReason: '',
    selfCheck: async () => ({ ok: true }),
    search: async () => { searchCalls++; return searchResult; },
  },
  checkedFor: null,
});

// 版控的 config/sop.json 會被每題重讀；測試期間換成測試設定，結束還原
const cfgPath = resolve(dirname(fileURLToPath(import.meta.url)), '../config/sop.json');
const cfgOrig = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf-8') : null;
const setCfg = (o) => writeFileSync(cfgPath, JSON.stringify({ allowedGroupIds: ['Cdept'], perGroupDaily: 2, cooldownSec: 0, lunaDaily: 3, ...o }));

try {
  setCfg({});
  const counts = () => [searchCalls, llmCalls].join(',');

  const pc = await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'pc' });
  check('電腦前中鍵（via=pc）→ answered 附出處', pc.status === 'answered' && pc.text.includes('出處'));
  const pcRow = db.get('SELECT * FROM sop_qa_log ORDER BY id DESC LIMIT 1');
  check('紀錄 group_id=luna:pc、名稱小帥（電腦）、存回答', pcRow.group_id === 'luna:pc' && pcRow.display_name === '小帥（電腦）' && pcRow.answer_text.includes('Gitea'));

  const dm = await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'line', caller: `line-${ADMIN}` });
  const dmRow = db.get('SELECT * FROM sop_qa_log ORDER BY id DESC LIMIT 1');
  check('管理員 LINE 私訊 → answered，紀錄 luna:line', dm.status === 'answered' && dmRow.group_id === 'luna:line' && dmRow.user_id === ADMIN);

  const before = counts();
  const denied = [
    ['非管理員私訊', { via: 'line', caller: `line-${OTHER}` }],
    ['群組 session', { via: 'line', caller: 'line-C' + 'c'.repeat(32) }],
    ['caller 空白', { via: 'line', caller: '' }],
    ['caller 夾雜字', { via: 'line', caller: `line-${ADMIN}x` }],
    ['未知 via', { via: 'ha' }],
    ['沒有 via', {}],
  ];
  for (const [name, o] of denied) {
    const r = await handleInternalAsk({ question: '發展基準檔案要怎麼做', ...o });
    check(`${name} → denied`, r.status === 'denied' && r.text === '');
  }
  check('被拒絕的都沒查知識庫、沒叫模型', counts() === before);

  check('題目太短 → invalid', (await handleInternalAsk({ question: '基準', via: 'pc' })).status === 'invalid');

  searchResult = { status: 'not_found', topCosine: 0.3 };
  const nf = await handleInternalAsk({ question: '今天天氣如何呢', via: 'pc' });
  check('找不到 → not_found 固定句', nf.status === 'not_found' && nf.text === NOT_FOUND_TEXT);
  searchResult = { status: 'ok', hits: [hit(1, '至 Gitea 上 TAG')], topCosine: 0.7 };

  // 已用 3 題（pc、dm、not_found）= lunaDaily
  const llmBefore = llmCalls;
  const lim = await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'pc' });
  check('小帥每日合計額度用完 → limited，沒叫模型', lim.status === 'limited' && llmCalls === llmBefore);

  const g1 = await handleAsk('SQL 怎麼防注入', { userId: 'U1', groupId: 'Cdept' });
  check('小帥的題數不吃群組額度', g1.result === 'answered');
  setCfg({ lunaDaily: 10 });
  await handleAsk('SQL 怎麼防注入', { userId: 'U2', groupId: 'Cdept' });
  const g3 = await handleAsk('SQL 怎麼防注入', { userId: 'U3', groupId: 'Cdept' });
  check('群組額度照常（2 題後擋）', g3.result === 'limited');
  check('群組額度滿了小帥照常', (await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'pc' })).status === 'answered');

  // 管理員用小帥問過（user_id=管理員）不能吃掉他在群組的個人額度
  setCfg({ lunaDaily: 10, perUserDaily: 1, perGroupDaily: 99 });
  const adminGroup = await handleAsk('SQL 怎麼防注入', { userId: ADMIN, groupId: 'Cdept' });
  check('管理員小帥題數不占群組個人額度', adminGroup.result === 'answered');

  setCfg({ lunaDaily: 10, lunaEnabled: false });
  check('lunaEnabled=false → denied', (await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'pc' })).status === 'denied');
  setCfg({ lunaDaily: 10 });

  llmImpl = async () => { throw new Error('Luna 掛了'); };
  const err = await handleInternalAsk({ question: '發展基準檔案要怎麼做', via: 'pc' });
  check('模型失敗 → error，有給提示文字', err.status === 'error' && err.text.length > 0);
  llmImpl = async () => '至 Gitea 上 TAG [1]';

  // ── 真的掛到 express 打一次 ──
  const app = express();
  app.use('/x', express.json({ limit: '16kb' }));
  const router = express.Router();
  plugin.http(router);
  app.use('/x/sop', router);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const post = (headers) => fetch(`http://127.0.0.1:${port}/x/sop/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ question: '發展基準檔案要怎麼做', via: 'pc' }),
  });
  const ok = await post({ 'X-Sop-Internal': 'luna' });
  const okBody = await ok.json();
  check('HTTP：有標頭 → 200 answered', ok.status === 200 && okBody.status === 'answered');
  check('HTTP：沒標頭 → 404', (await post({})).status === 404);
  check('HTTP：帶 cf-ray → 404', (await post({ 'X-Sop-Internal': 'luna', 'cf-ray': 'x' })).status === 404);
  server.closeAllConnections();
  await new Promise(r => server.close(r));
} finally {
  if (cfgOrig != null) writeFileSync(cfgPath, cfgOrig); else rmSync(cfgPath, { force: true });
}

console.log(fails ? `\n${fails} 項失敗` : '\n全部通過');
process.exitCode = fails ? 1 : 0; // 不用 process.exit：Windows 上 fetch 的連線還在收尾時硬結束會觸發 libuv assertion
