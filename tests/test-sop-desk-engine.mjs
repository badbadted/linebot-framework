/**
 * sop-desk 引擎測試：六個子命令（假檢索＋記憶體歷史），以及實際 spawn 一次 health
 * 檢查輸出每行都是 JSON、全是 ASCII、最後一行是 result（install-as-app-standard 第 9 節）
 */
import { spawnSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { run } from '../apps/sop-desk/engine.mjs';
import { openHistory } from '../apps/sop-desk/history.mjs';
import { parseHeader } from '../plugins/sop/retriever.js';

let fail = 0;
function check(label, cond) {
  console.log(`${cond ? '✓' : '✗'} ${label}`);
  if (!cond) fail++;
}

const H = (id, title, c = 0.7) => {
  const content = `【1150101${title}V1.0】(測試部SOP)\n內容${id} 參考 https://intra.example/doc`;
  return { id, scope: 'skill:rag', content, header: parseHeader(content), cosine: c };
};
const pool = [H(1, '測試部-甲'), H(2, '測試部-甲'), H(3, '測試部-乙')];
let mode = 'ok';
const retriever = {
  size: 3, meta: { exported_at: '2026-11-28T00:00:00Z' }, disabledReason: '', maybeReload() {},
  search: async () => (mode === 'nf' ? { status: 'not_found', topCosine: 0.4, nearest: [H(9, '測試部-丁', 0.4)] }
    : mode === 'off' ? { status: 'disabled', reason: '沒有檔案' } : { status: 'ok', topCosine: 0.7, hits: pool }),
  getByIds: ids => ids.map(id => pool.find(h => h.id === id)).filter(Boolean).map(({ cosine, ...h }) => h),
};
const history = openHistory(':memory:');
const deps = { retriever, history, ollamaUp: async () => true };
const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const h = await run('health', {}, deps);
check('health 回引擎版本、段數、Ollama', h.engineVersion && h.kb.count === 3 && h.ollama === true);

check('問題太短 → INVALID', (await err(() => run('ask', { q: '問' }, deps)))?.code === 'INVALID');

const a = await run('ask', { q: 'SQL 怎麼防注入' }, deps);
check('ask 回段落、hitIds、組好的 prompt（含規則與文件）', a.status === 'ok' && a.hits.length === 3 && a.hitIds.join() === '1,2,3'
  && a.prompt.includes('NO_ANSWER') && a.prompt.includes('<文件 n="1"') && a.prompt.includes('<問題>'));
check('ask 要回答時先不寫歷史', history.list().length === 0);

const raw = await run('ask', { q: 'SQL 怎麼防注入', raw: true }, deps);
check('只看原文 → 直接寫歷史', raw.status === 'raw' && raw.id > 0 && history.list().length === 1);

mode = 'nf';
const nf = await run('ask', { q: '今天天氣如何' }, deps);
check('找不到 → 最接近段落、寫歷史', nf.status === 'not_found' && nf.nearest[0].title === '測試部-丁' && history.list().length === 2);
mode = 'off';
check('知識庫停用 → KB_DISABLED', (await err(() => run('ask', { q: 'SQL 怎麼防注入' }, deps)))?.code === 'KB_DISABLED');
mode = 'ok';

const fin = await run('finish', { q: 'SQL 怎麼防注入', hitIds: [1, 2, 3], cosines: { 1: 0.7 }, topCosine: 0.7, durationMs: 3200,
  raw: '1. 用參數化 [2]\n看 https://evil.example/x 與 https://intra.example/doc' }, deps);
check('finish：驗引用、出處重新編號', fin.status === 'answered' && fin.answer.includes('用參數化 [1]') && fin.sources[0].title === '測試部-乙');
check('finish：陌生網址拿掉、文件內網址保留', !fin.answer.includes('evil') && fin.answer.includes('https://intra.example/doc'));
const saved = history.get(fin.id);
check('finish 寫進歷史（含段落與出處）', saved.status === 'answered' && saved.hits.length === 3 && saved.sources.length === 1 && saved.duration_ms === 3200);

const nfm = await run('finish', { q: 'SQL 怎麼防注入', hitIds: [1, 2, 3], raw: 'NO_ANSWER' }, deps);
check('模型說不足以回答 → not_found(model)', nfm.status === 'not_found' && nfm.reason === 'model');
const nocite = await run('finish', { q: 'SQL 怎麼防注入', hitIds: [1, 2, 3], raw: '沒有引用的亂寫答案' }, deps);
check('沒引用 → 當找不到', nocite.status === 'not_found');
const fe = await run('finish', { q: 'SQL 怎麼防注入', hitIds: [1, 2, 3], error: { kind: 'rate_limited', message: 'Claude 額度到上限' } }, deps);
check('Claude 失敗 → 記 error', fe.status === 'error' && history.get(fe.id).error.includes('額度'));
check('段落 id 對不上（知識庫剛換）→ KB_CHANGED', (await err(() => run('finish', { q: 'SQL 怎麼防注入', hitIds: [1, 99], raw: 'x [1]' }, deps)))?.code === 'KB_CHANGED');

const list = await run('history-list', {}, deps);
check('history-list', list.items.length === 6);
check('history-get', (await run('history-get', { id: fin.id }, deps)).answer.includes('參數化'));
check('history-get 找不到 → NOT_FOUND', (await err(() => run('history-get', { id: 9999 }, deps)))?.code === 'NOT_FOUND');
check('history-remove', (await run('history-remove', { id: fin.id }, deps)).ok === true && (await run('history-list', {}, deps)).items.length === 5);
check('不認得的子命令 → UNKNOWN_CMD', (await err(() => run('rm -rf', {}, deps)))?.code === 'UNKNOWN_CMD');

// 實際 spawn health：每行 JSON、純 ASCII、最後一行 result
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const r = spawnSync(process.execPath, ['apps/sop-desk/engine.mjs', 'health'], { cwd: ROOT, input: '{}', encoding: 'utf8', timeout: 30000 });
const lines = r.stdout.split('\n').filter(Boolean);
const parsed = lines.map(l => { try { return JSON.parse(l); } catch { return null; } });
check('實跑 health：每行都是 JSON', lines.length > 0 && parsed.every(Boolean));
check('實跑 health：輸出全是 ASCII', /^[\x00-\x7f]*$/.test(r.stdout));
check('實跑 health：最後一行是 result', parsed.at(-1)?.type === 'result' && typeof parsed.at(-1).data.kb.count === 'number');
const bad = spawnSync(process.execPath, ['apps/sop-desk/engine.mjs', 'nope'], { cwd: ROOT, input: '{}', encoding: 'utf8', timeout: 30000 });
check('實跑不認得的子命令：最後一行 error、結束碼 1', JSON.parse(bad.stdout.trim().split('\n').pop()).type === 'error' && bad.status === 1);

history.close();
console.log(fail ? `\n${fail} 項失敗` : '\n全部通過');
process.exit(fail ? 1 : 0);
