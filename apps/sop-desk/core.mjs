/**
 * sop-desk 共用純函式（引擎與舊伺服器版共用）
 */

export const Q_MIN = 4;
export const Q_MAX = 500;

const docKey = h => `${h.header.docName}|${h.header.version}`;

/** 段落轉成給畫面的格式；docN = 送給模型時的文件編號（同 answer.js groupByDoc 的順序） */
export function hitsToDto(hits, cosines = {}) {
  const order = new Map();
  return hits.map(h => {
    if (!order.has(docKey(h))) order.set(docKey(h), order.size + 1);
    const cos = h.cosine ?? cosines[h.id] ?? 0;
    return {
      id: h.id, docN: order.get(docKey(h)), title: h.header.title, version: h.header.version, date: h.header.date,
      category: h.header.category, isIndex: h.header.isIndex, cosine: Number(Number(cos).toFixed(3)), content: h.content,
    };
  });
}

/** answer.js 的 LINE 版格式拆成正文＋出處清單（出處對到段落 id） */
export function splitAnswer(text, cited, dtoHits) {
  let body = String(text || '').replace(/^文件問答\n/, '');
  const cut = body.indexOf('\n\n出處\n');
  if (cut >= 0) body = body.slice(0, cut);
  const sources = (cited || []).map((docN, i) => {
    const hs = dtoHits.filter(h => h.docN === docN);
    return { n: i + 1, docN, title: hs[0]?.title || '', version: hs[0]?.version || '', date: hs[0]?.date || '', hitIds: hs.map(h => h.id) };
  });
  return { body: body.trim(), sources };
}

export function validQuestion(q) {
  const s = String(q || '').trim();
  if (s.length < Q_MIN || s.length > Q_MAX) return { error: `問題請寫 ${Q_MIN}～${Q_MAX} 字` };
  return { q: s };
}

/** 非 ASCII 轉 \uXXXX（引擎與頁面之間的 JSON 一律純 ASCII） */
export const asciiJson = o => JSON.stringify(o).replace(/[\u0080-￿]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
