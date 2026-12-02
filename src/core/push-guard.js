/**
 * 推播記帳與上限（2026-12-02）
 *
 * 起因：2026-11 推播額度 200 則用完，成功的推播沒有記錄，查不出誰用掉的；
 * 一次群組推播依群組人數扣（妞揪群約 29 人，一次就扣 29 則）。
 *
 * 做法：包住 lineApi.push / multicast（直接改同一個物件，plugin 拿到的就是包過的）
 * - 每次推播（成功、失敗、被擋）都記進 _system DB 的 push_log：時間、來源、對象前綴、扣幾則
 * - 來源：呼叫端給 meta.source；沒給就從呼叫堆疊抓「檔案:行號」，不必逐一改呼叫點
 * - 上限（被擋就丟 Error，呼叫端原本就有 catch）：
 *   ① 群組推播超過 PUSH_GROUP_MAX 則（預設 5）要 meta.allowGroup，否則擋
 *   ② 今天已推 PUSH_DAILY_MAX 則（預設 15）以上，只放行 meta.priority === 'critical'
 *   ③ 本月剩 PUSH_MONTH_RESERVE 則（預設 20）以下，只放行 critical
 */

const GROUP_COUNT_TTL_MS = 3600_000;
const QUOTA_TTL_MS = 10 * 60_000;
const UNKNOWN_GROUP_COST = 30; // 查不到人數：當成大群，寧可擋

const envInt = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

/** 台灣時間的日期 YYYY-MM-DD */
export function taipeiDay(now = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}

/** 從呼叫堆疊抓第一個不是框架推播層的位置，回「plugins/niujiu/index.js:455」這種 */
export function callerOf(stack = new Error().stack) {
  const lines = String(stack || '').split('\n').slice(1);
  for (const l of lines) {
    if (/push-guard\.js|line-api\.js|reply-extras\.js|node:internal|node_modules/.test(l)) continue;
    const m = /((?:src|plugins|bin|tests)[\\/][^\s:)]+):(\d+)/.exec(l.replace(/\\/g, '/'));
    if (m) return `${m[1]}:${m[2]}`;
  }
  return 'unknown';
}

const toKind = (to) => (/^[CR]/.test(String(to)) ? 'group' : 'user');

/**
 * @param {object} lineApi   createLineAPI 的回傳（會被直接改寫 push / multicast）
 * @param {object} deps
 * @param {object} deps.db              database provider 的 wrapper（run/get/all/exec）；沒有就只印 log 不記帳
 * @param {() => number} [deps.now]
 * @param {(to:string)=>boolean} [deps.isAdminTarget] 推給管理員本人時才存前 30 字（其他人的內容不存）
 */
export function attachPushGuard(lineApi, { db = null, now = () => Date.now(), isAdminTarget = () => false } = {}) {
  if (lineApi.__pushGuard) return lineApi;
  const rawPush = lineApi.push.bind(lineApi);
  const rawMulticast = lineApi.multicast?.bind(lineApi);

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        day TEXT NOT NULL,
        source TEXT NOT NULL,
        to_prefix TEXT NOT NULL,
        kind TEXT NOT NULL,
        cost INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        error TEXT,
        preview TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_push_log_day ON push_log(day);
    `);
  }

  const groupCount = new Map(); // groupId → { n, at }
  async function costOf(to) {
    if (toKind(to) !== 'group') return 1;
    const c = groupCount.get(to);
    if (c && now() - c.at < GROUP_COUNT_TTL_MS) return c.n;
    let n = null;
    try { n = await lineApi.getGroupMemberCount?.(to); } catch { /* 查不到 */ }
    const cost = Number.isFinite(n) && n > 0 ? n : UNKNOWN_GROUP_COST;
    groupCount.set(to, { n: cost, at: now() });
    return cost;
  }

  let quotaCache = null; // { limit, used, at }
  async function monthLeft() {
    if (!lineApi.getQuota) return null;
    if (!quotaCache || now() - quotaCache.at > QUOTA_TTL_MS) {
      try { quotaCache = { ...(await lineApi.getQuota()), at: now() }; } catch { return null; }
    }
    if (!quotaCache.limit) return null;
    return quotaCache.limit - quotaCache.used;
  }

  const sentToday = () => (db ? db.get('SELECT COALESCE(SUM(cost), 0) n FROM push_log WHERE day = ? AND ok = 1', taipeiDay(now())).n : 0);

  function record({ source, to, kind, cost, ok, error = null, payload }) {
    let preview = null;
    if (kind === 'user' && isAdminTarget(to)) {
      const m = Array.isArray(payload) ? payload[0] : payload;
      preview = String(typeof m === 'string' ? m : (m?.text || m?.altText || '')).slice(0, 30);
    }
    const status = ok ? 'ok' : (error?.startsWith('blocked') ? 'blocked' : 'fail');
    console.log(`[push] ${status} source=${source} to=${String(to).slice(0, 8)} cost=${cost}${error ? ` ${error.slice(0, 80)}` : ''}`);
    if (!db) return;
    try {
      db.run('INSERT INTO push_log (at, day, source, to_prefix, kind, cost, ok, error, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        now(), taipeiDay(now()), source, String(to).slice(0, 8), kind, cost, ok ? 1 : 0, error, preview);
      if (ok && quotaCache) quotaCache.used += cost; // 本地先加，下次查詢前也算得準
    } catch (err) { console.warn(`[push] 記帳失敗：${err.message}`); }
  }

  /** 回擋下的原因；放行回 null */
  async function blockReason({ kind, cost, meta }) {
    const groupMax = envInt('PUSH_GROUP_MAX', 5);
    const dailyMax = envInt('PUSH_DAILY_MAX', 15);
    const reserve = envInt('PUSH_MONTH_RESERVE', 20);
    const critical = meta.priority === 'critical';
    if (kind === 'group' && cost > groupMax && !meta.allowGroup) return `blocked: 群組推播會扣 ${cost} 則（上限 ${groupMax}），要推請明確允許，或改走免費回覆`;
    if (critical) return null;
    const today = sentToday();
    // 明確允許的群組推播（人已經看過會扣幾則才按「推」）不算每日上限，只守月底保留
    if (!meta.allowGroup && today + cost > dailyMax) return `blocked: 今天已推 ${today} 則，再推 ${cost} 則會超過每日上限 ${dailyMax}`;
    const left = await monthLeft();
    if (left != null && left - cost < reserve) return `blocked: 本月只剩 ${left} 則，保留 ${reserve} 則給重要通知`;
    return null;
  }

  async function guarded(to, payload, meta, send, kindOverride, costOverride) {
    const source = String(meta.source || callerOf());
    const kind = kindOverride || toKind(to);
    const cost = costOverride ?? await costOf(to);
    const reason = await blockReason({ kind, cost, meta });
    if (reason) {
      record({ source, to, kind, cost, ok: false, error: reason, payload });
      throw new Error(`LINE push ${reason}`);
    }
    try {
      const res = await send();
      record({ source, to, kind, cost, ok: true, payload });
      return res;
    } catch (err) {
      record({ source, to, kind, cost, ok: false, error: String(err.message || err), payload });
      throw err;
    }
  }

  lineApi.push = (to, text, meta = {}) => guarded(to, text, meta || {}, () => rawPush(to, text));
  if (rawMulticast) {
    lineApi.multicast = (userIds, text, meta = {}) => {
      const ids = Array.isArray(userIds) ? userIds : [userIds];
      return guarded(`multicast:${ids.length}`, text, meta || {}, () => rawMulticast(userIds, text), 'multicast', ids.length);
    };
  }

  /** 最近 days 天依來源彙總（/api/push-log、額度警示用） */
  lineApi.pushSummary = (days = 7) => {
    if (!db) return [];
    const since = taipeiDay(now() - (days - 1) * 86400_000);
    return db.all(`SELECT source, kind, SUM(CASE WHEN ok = 1 THEN cost ELSE 0 END) used, SUM(ok) sent,
        SUM(CASE WHEN ok = 0 AND error LIKE 'blocked%' THEN 1 ELSE 0 END) blocked,
        SUM(CASE WHEN ok = 0 AND (error IS NULL OR error NOT LIKE 'blocked%') THEN 1 ELSE 0 END) failed
      FROM push_log WHERE day >= ? GROUP BY source, kind ORDER BY used DESC`, since);
  };
  lineApi.__pushGuard = true;
  return lineApi;
}
