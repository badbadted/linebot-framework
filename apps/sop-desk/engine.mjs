#!/usr/bin/env node
/**
 * 公司文件查詢 本機引擎（Install as app 頁面用 desktop.childProcess.spawn 叫它）
 *
 *   node apps/sop-desk/engine.mjs <子命令>    參數：stdin 一份 JSON；輸出：stdout 一行一個 JSON 事件（純 ASCII）
 *
 * 子命令：health、ask、finish、history-list、history-get、history-remove
 * 兩段式問答：ask 檢索並組好 prompt → 頁面用 sample 問 Claude → finish 驗引用、過濾網址、寫歷史。
 * 檢索與後處理全部沿用 plugins/sop（和 LINE /sop 同一套），頁面不複製這些邏輯。
 * 依 C:/Ted/docs/playbook/install-as-app-standard.md 第 4.4 節的引擎協定。
 */

import { resolve, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { buildPrompt, groupByDoc, postProcess } from '../../plugins/sop/answer.js';
import { hitsToDto, splitAnswer, validQuestion, asciiJson } from './core.mjs';

export const ENGINE_VERSION = '1.0.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {string} cmd
 * @param {object} p  stdin 的 JSON
 * @param {{ retriever, history, ollamaUp: () => Promise<boolean> }} deps
 */
export async function run(cmd, p = {}, deps) {
  const { retriever, history } = deps;

  switch (cmd) {
    case 'health': {
      retriever.maybeReload();
      const meta = retriever.meta;
      return {
        engineVersion: ENGINE_VERSION,
        kb: { count: retriever.size, exportedAt: meta.exported_at || null, disabled: retriever.disabledReason || null },
        ollama: await deps.ollamaUp(),
      };
    }

    case 'ask': {
      const v = validQuestion(p.q);
      if (v.error) throw fail('INVALID', v.error);
      const found = await retriever.search(v.q);
      if (found.status === 'disabled') throw fail('KB_DISABLED', `知識庫停用：${found.reason}`);
      const base = { question: v.q, mode: p.raw ? 'raw' : 'answer', topCosine: found.topCosine };

      if (found.status === 'not_found') {
        const nearest = hitsToDto(found.nearest || []);
        const id = history.add({ ...base, status: 'not_found', hits: nearest });
        return { id, status: 'not_found', topCosine: found.topCosine, nearest };
      }
      const hits = hitsToDto(found.hits);
      if (p.raw) {
        const id = history.add({ ...base, status: 'raw', hits });
        return { id, status: 'raw', topCosine: found.topCosine, hits };
      }
      const { system, messages } = buildPrompt(v.q, groupByDoc(found.hits));
      return {
        status: 'ok', topCosine: found.topCosine, hits,
        hitIds: found.hits.map(h => h.id),
        prompt: `${system}\n\n${messages[0].content}`,
      };
    }

    case 'finish': {
      const v = validQuestion(p.q);
      if (v.error) throw fail('INVALID', v.error);
      const ids = Array.isArray(p.hitIds) ? p.hitIds.map(Number).filter(Number.isFinite) : [];
      const raw = retriever.getByIds(ids);
      if (!ids.length || raw.length !== ids.length) throw fail('KB_CHANGED', '知識庫剛更新，請重問一次');
      const cos = p.cosines && typeof p.cosines === 'object' ? p.cosines : {};
      const hits = hitsToDto(raw, cos);
      const base = { question: v.q, mode: 'answer', topCosine: p.topCosine ?? null, durationMs: p.durationMs ?? null, hits };

      if (p.error) {
        const id = history.add({ ...base, status: 'error', error: String(p.error.message || p.error.kind || '回答失敗').slice(0, 300) });
        return { id, status: 'error' };
      }
      const out = postProcess(String(p.raw || ''), groupByDoc(raw));
      if (out.status === 'not_found') {
        const id = history.add({ ...base, status: 'not_found' });
        return { id, status: 'not_found', reason: 'model' };
      }
      const { body, sources } = splitAnswer(out.text, out.cited, hits);
      const id = history.add({ ...base, status: 'answered', answer: body, sources });
      return { id, status: 'answered', answer: body, sources };
    }

    case 'history-list':
      return { items: history.list() };

    case 'history-get': {
      const item = history.get(Number(p.id));
      if (!item) throw fail('NOT_FOUND', '找不到這筆紀錄');
      return item;
    }

    case 'history-remove':
      return { ok: history.remove(Number(p.id)) };

    default:
      throw fail('UNKNOWN_CMD', `不認得的指令：${cmd}`);
  }
}

// ── 直接執行：接 stdin／stdout ──────────────────────────
async function realDeps() {
  const { createRetriever } = await import('../../plugins/sop/retriever.js');
  const { embedText, OLLAMA_URL } = await import('../../plugins/sop/embed.js');
  const { openHistory } = await import('./history.mjs');
  const retriever = createRetriever({ dbPath: resolve(ROOT, 'data/kb/sop-kb.db'), embed: embedText, minCosine: 0.62 });
  retriever.load();
  const history = openHistory(resolve(ROOT, 'data/sop-desk/history.db'));
  const ollamaUp = async () => {
    try { return (await fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
  };
  return { retriever, history, ollamaUp };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const out = o => process.stdout.write(`${asciiJson(o)}\n`);
  let input = '';
  for await (const c of process.stdin) input += c;
  let deps;
  try {
    deps = await realDeps();
    const payload = input.trim() ? JSON.parse(input) : {};
    out({ type: 'result', data: await run(process.argv[2], payload, deps) });
  } catch (e) {
    const msg = /ECONNREFUSED|Ollama/.test(e.message) ? `Ollama 連不上：${e.message}` : e.message;
    out({ type: 'error', code: e.code || 'ENGINE', message: msg });
    process.exitCode = 1;
  } finally {
    deps?.history.close();
  }
}
