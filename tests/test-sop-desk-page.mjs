/**
 * sop-desk Install as app 頁面測試（install-as-app-standard 第 9 節）
 *  - 抽出 <script id="core"> 用 vm 跑純函式
 *  - 靜態檢查：manifest、權限與實際呼叫一致、版本號、不用 innerHTML、無 emoji、固定淡色、無外部資源
 */
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

let fail = 0;
function check(label, cond) {
  console.log(`${cond ? '✓' : '✗'} ${label}`);
  if (!cond) fail++;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(resolve(ROOT, 'apps/sop-desk/artifact/sop-desk.html'), 'utf8');

// ── core 純函式 ──
const coreSrc = /<script id="core">([\s\S]*?)<\/script>/.exec(html)?.[1];
check('有 <script id="core">', !!coreSrc);
const ctx = { globalThis: {} };
ctx.globalThis = ctx;
vm.runInNewContext(coreSrc, ctx);
const C = ctx.Core;
check('ascii：中文轉 \\uXXXX', C.ascii('{"q":"問"}') === '{"q":"\\u554f"}');
check('pickNode：取 where node 第一個 node.exe', C.pickNode('C:\\Program Files\\nodejs\\node.exe\r\nC:\\other\\node.exe\r\n') === 'C:\\Program Files\\nodejs\\node.exe');
check('pickNode：找不到回 null', C.pickNode('INFO: Could not find files') === null);
const sl = C.splitLines('{"a":1}\n{"b":2}\n{"c"');
check('splitLines：完整行與半行分開', sl.lines.length === 2 && sl.rest === '{"c"');
const sc = C.splitCites('甲 [1]，乙 [2]');
check('splitCites：切出引用', sc.filter(p => p.cite).map(p => p.cite).join() === '1,2' && sc.map(p => p.text).join('') === '甲 [1]，乙 [2]');
check('copyText：含出處與「以原檔為準」', C.copyText('答', [{ n: 1, title: '甲', version: 'V1.0', date: '115/01/01' }]).includes('[1] 甲 V1.0（115/01/01）'));
const now = new Date(2026, 10, 28, 9, 0);
const g = C.groupHistory([{ created_at: '2026-11-28 08:00:00' }, { created_at: '2026-11-27 23:00:00' }, { created_at: '2026-11-01 08:00:00' }], now);
check('groupHistory：今天／昨天／更早', g.map(x => x.name).join() === '今天,昨天,更早');
check('kbAge：超過 14 天標過期', C.kbAge('2026-11-01T00:00:00Z', Date.parse('2026-11-28T00:00:00Z')).stale === true && C.kbAge(null).text === '匯出時間未知');
check('sampleErrorKind：錯誤碼分類', C.sampleErrorKind('cancelled') === 'cancelled' && C.sampleErrorKind('not_granted') === 'off'
  && C.sampleErrorKind('rate_limited') === 'rate' && C.sampleErrorKind('session_expired') === 'login' && C.sampleErrorKind('weird') === 'other');

// ── 靜態檢查 ──
const manifest = JSON.parse(/<script type="application\/json" id="claude-artifacts-manifest">([\s\S]*?)<\/script>/.exec(html)?.[1] || '{}');
check('manifest 只有 full-access', JSON.stringify(manifest.permissions) === '["full-access"]');
check('沒用到 manifest 沒列的權限（通知、選單列、快捷鍵、浮動）', !/desktop\.(notification|tray|globalShortcut|screen)\b/.test(html));
check('有 APP.version 且畫面顯示', /version:\s*'\d+\.\d+\.\d+'/.test(html) && html.includes('`v${APP.version}`'));
check('標題 2～4 字', /<title>[^<]{2,4}<\/title>/.test(html));
check('不用 innerHTML／insertAdjacentHTML／document.write', !/innerHTML|insertAdjacentHTML|document\.write/.test(html));
check('沒有 emoji', !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html));
check('固定淡色：沒有 prefers-color-scheme', !/prefers-color-scheme/.test(html) && /color-scheme:\s*light/.test(html));
const urls = (html.match(/https?:\/\/[^\s"'`)<]+/g) || []).filter(u => !u.startsWith('http://www.w3.org/'));
check('沒有載外部資源（除 SVG 命名空間）', urls.length === 0);
check('有 install 與四種權限狀態畫面', ['install.request', "'prompt'", "'denied'", 'permissions.manage', '重新檢查'].every(s => html.includes(s)));
check('引擎用 spawn、exec 只跑 where node', /childProcess\.spawn\(NODE, \[APP\.engine, cmd\]/.test(html) && (html.match(/childProcess\.exec\(/g) || []).length === 1 && html.includes("exec('where node'"));
check('sample 用 quick、有停止', html.includes("modelTier: 'quick'") && html.includes('state.ctl?.abort()'));
check('sample 沒有傳 tools', !/sample\([^)]*tools/.test(html));

console.log(fail ? `\n${fail} 項失敗` : '\n全部通過');
process.exit(fail ? 1 : 0);
