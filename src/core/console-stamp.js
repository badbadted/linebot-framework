/**
 * log 時間戳與輪替（2026-12-02）
 *
 * - import 這個檔就會把 console.log／info／warn／error 加上台灣時間前綴「12-02 10:58:23」
 *   （server.log 原本沒時間，對不出哪一天出的事）。要放在 src/index.js 第一個 import。
 * - rotateLog：server.log 超過上限就複製成 .1（舊的往後推，留 keep 份、權限 600），再把原檔清成 0。
 *   不能改名：launchd 的 StandardOutPath 握著原檔，改名後還是寫進舊檔。
 */
import { copyFileSync, chmodSync, existsSync, renameSync, statSync, truncateSync } from 'node:fs';

const fmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
/** 「12-02 10:58:23」（用 formatToParts 自己拼，不同機器的地區格式不一樣） */
export const stamp = (d = new Date()) => {
  const p = Object.fromEntries(fmt.formatToParts(d).map(x => [x.type, x.value]));
  return `${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
};

if (!console.__stamped) {
  for (const k of ['log', 'info', 'warn', 'error']) {
    const orig = console[k].bind(console);
    console[k] = (...args) => orig(stamp(), ...args);
  }
  console.__stamped = true;
}

/**
 * @returns {{ rotated: boolean, size: number }}
 */
export function rotateLog(path, { maxBytes = 5 * 1024 * 1024, keep = 3 } = {}) {
  if (!existsSync(path)) return { rotated: false, size: 0 };
  const size = statSync(path).size;
  if (size <= maxBytes) return { rotated: false, size };
  for (let i = keep; i >= 1; i--) {
    const from = i === 1 ? null : `${path}.${i - 1}`;
    if (from && existsSync(from)) renameSync(from, `${path}.${i}`);
  }
  copyFileSync(path, `${path}.1`);
  try { chmodSync(`${path}.1`, 0o600); } catch { /* Windows 沒差 */ }
  truncateSync(path, 0);
  return { rotated: true, size };
}
