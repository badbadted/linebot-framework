/**
 * 小帥的「要不要開口」判斷（純邏輯，時鐘與計時器可注入，方便測試）
 *
 * 三種觸發：
 *   mention — 訊息提到小帥 → 一定回
 *   idle    — 連續 idleThreshold 則沒提到小帥 → 交給 AI 決定要不要插話
 *   window  — 小帥開口後 windowMs 內，每則新訊息交給 AI 用語意判斷「是不是在跟小帥說話」
 *             是 → 當成被點名（onFire 回 asMention），照被點名的規則回，並重開視窗
 *             不是、但 AI 想插一句 → 一個視窗最多 windowMaxReplies 句、跟上一句至少隔 windowCooldownMs，
 *             這種插話不延長視窗；onFire 收到 allowChimeIn 告訴它現在能不能插話
 *             每個視窗最多判斷 windowMaxJudges 次
 *
 * 共通規則：
 *   - 只在講話時段內（台北時間 hours.start～hours.end）
 *   - 回覆前隨機等 delayMs[0]～delayMs[1]；等待中又有新訊息 → 改看最新那句、重新計時（mention 優先權最高）
 *   - 同一群 cooldownMs 內最多回一次
 *   - 從觸發到送出最多 maxWaitMs（LINE replyToken 會過期），超過就放棄
 *   - 同一個人斷成好幾則連續傳（2026-10-29）：當成同一句話——等這個人安靜 burstQuietMs 才開口（從第一則起最多等 burstMaxMs），
 *     給 AI 的觸發句是這幾則合併（「為什麼／你也有貼圖／你也是會花錢買貼圖的人嗎」），replyToken 用最新一則的；
 *     AI 還在想、回答還沒送出時同一個人又補一句 → 前一個作廢（onFire 收到的 isCancelled() 變 true），用合併後的內容重想一次；
 *     已經送出（onFire 呼叫 markSent()）就算了，下一則只回新補的。不同人不合併。
 */

export const DEFAULTS = {
  hours: { start: 9 * 60, end: 22 * 60 + 30 }, // 分鐘數，台北時間
  idleThreshold: 20,
  windowMs: 5 * 60_000,
  windowMaxJudges: 10,
  windowMaxReplies: 2,       // 不是在跟小帥說話時，一個視窗內最多自己插幾句
  windowCooldownMs: 60_000,  // 自己插話跟上一句至少隔多久
  delayMs: [2000, 6000],
  cooldownMs: 15_000,
  maxWaitMs: 20_000,
  maxDebounceMs: 8000,   // 一直有人講話時，最多延後這麼久就要開口（不然熱絡的群永遠等不到）
  burstQuietMs: 5000,    // 同一個人連續傳：他安靜這麼久才算講完
  burstMaxMs: 15000,     // 同一個人一直傳：從第一則起最多等這麼久就要開口
  bufferSize: 50,
};

const PRIORITY = { window: 1, idle: 2, mention: 3 };

/** 台北時間的「當天第幾分鐘」 */
export function taipeiMinutes(ts) {
  const d = new Date(ts + 8 * 3600_000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function createBrain({
  cfg = {},
  isEnabled,
  onFire,                     // async (chatId, { mode, replyToken, transcript }) => { replied: boolean, text?: string }
  onObserve = null,           // (chatId, item) => void：每記一則就通知（小帥存進 DB，bot 重開後還記得最近對話）
  onSkip = null,              // (chatId, job) => void：排好的工作沒送出就放棄（這則的 replyToken 沒用到）
  onSupersede = null,         // (chatId, job) => void：還在想的回答被同一個人補的話取代（那則不要送）
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
}) {
  const c = { ...DEFAULTS, ...cfg, hours: { ...DEFAULTS.hours, ...(cfg.hours || {}) } };
  const chats = new Map();

  function st(chatId) {
    if (!chats.has(chatId)) {
      chats.set(chatId, {
        buf: [], unmentioned: 0, windowUntil: 0, windowJudges: 0, windowReplies: 0,
        lastReplyAt: -Infinity, pending: null, busy: false, inflight: null,
      });
    }
    return chats.get(chatId);
  }

  function inHours(ts = now()) {
    const m = taipeiMinutes(ts);
    return m >= c.hours.start && m < c.hours.end;
  }

  /** 記下一則訊息（所有群組文字都進來；/ 開頭的指令不進對話紀錄） */
  function observe(chatId, entry, { restoring = false } = {}) {
    if (!entry?.text || entry.text.trim().startsWith('/')) return null;
    const s = st(chatId);
    const item = { name: entry.name || '', userId: entry.userId || '', text: entry.text, ts: entry.ts ?? now(), self: !!entry.self };
    if (entry.imageId) item.imageId = String(entry.imageId); // 照片：之後有人問才下載來看
    s.buf.push(item);
    if (s.buf.length > c.bufferSize) s.buf.splice(0, s.buf.length - c.bufferSize);
    if (!restoring && onObserve) { try { onObserve(chatId, item); } catch (err) { console.warn(`[xiaoshuai] onObserve：${err.message}`); } }
    return item; // 回傳參考，呼叫端可事後補上名字
  }

  /**
   * 沒命中指令的群組訊息。回傳 true = 小帥在這群開著（接手，不交給其他 AI）
   */
  /**
   * trigger：觸發這次的那則訊息（observe 回傳的物件）。等待中被新訊息合併時，
   * 點名那句會保留下來，AI 才知道真正要回的是哪一句
   */
  /** judge：不確定是不是在叫小帥（引用他的話、句中提到他）→ 視窗沒開也先判斷一次，不是在跟他說話就不出聲 */
  function handle(chatId, { replyToken, isMention, judge = false, trigger = null }) {
    if (!isEnabled(chatId)) return false;
    const s = st(chatId);
    const t = now();

    if (!inHours(t)) { s.unmentioned = 0; return true; } // 時段外不講話，也不累積插話計數

    if (isMention) s.unmentioned = 0;
    else s.unmentioned++;

    let mode = null;
    if (isMention) mode = 'mention';
    else if (windowOpen(s, t) || judge) mode = 'window';
    else if (s.unmentioned >= c.idleThreshold) mode = 'idle';
    else if (s.pending) mode = s.pending.mode; // 正在等著回：沿用原本的模式，改看最新這句
    else if (sameSpeakerThinking(s, trigger)) mode = s.inflight.job.mode; // 同一個人在小帥想的時候補話：沿用那則的模式
    if (!mode) return true;
    if (mode === 'idle') s.unmentioned = 0;

    // 合併等待中的工作：模式取優先權高的，replyToken 與時間用最新的
    const prev = s.pending;
    if (prev) clearTimer(prev.timer);
    const who = trigger?.userId || null;
    // 同一個人還在想著回的那句（回答還沒送出）：作廢，跟這句合併重想
    const fly = s.inflight;
    const flyBurst = !prev && sameSpeakerThinking(s, trigger);
    if (flyBurst) {
      fly.cancelled = true;
      try { onSupersede?.(chatId, fly.job); } catch (err) { console.error(`[xiaoshuai] onSupersede error: ${err.message}`); }
    }
    const base = flyBurst ? fly.job : prev;
    const burst = !!(who && base && base.trigger?.userId === who);
    const merged = base && PRIORITY[base.mode] > PRIORITY[mode] ? base.mode : mode;
    const keepPrevTrigger = !burst && prev && merged === prev.mode && prev.mode === 'mention' && !isMention;
    const job = {
      mode: merged, replyToken, receivedAt: t, firstAt: prev?.firstAt ?? t, timer: null,
      burst, burstAt: burst ? (base.burstAt ?? base.firstAt ?? t) : t,
      judge: merged === 'window' && (judge || (burst && !!base.judge)),
      trigger: burst ? mergeTrigger(base.trigger, trigger) : keepPrevTrigger ? prev.trigger : trigger,
    };
    s.pending = job;
    schedule(chatId, job);
    return true;
  }

  /** 小帥正在想、還沒送出的那則，是不是這個人講的 */
  function sameSpeakerThinking(s, trigger) {
    const fly = s.inflight;
    return !!(trigger?.userId && fly && !fly.sent && !fly.cancelled && fly.job.trigger?.userId === trigger.userId);
  }

  /** 同一個人連續幾則 → 一句（「為什麼／你也有貼圖」）；其他欄位（回覆到的訊息等）用最新那則的 */
  function mergeTrigger(a, b) {
    if (!a) return b;
    if (!b) return a;
    const parts = [...(a.parts || [a.text]), b.text].filter(x => x != null && String(x).trim());
    return { ...a, ...b, parts, text: parts.join('／') };
  }

  function windowOpen(s, t) {
    return t < s.windowUntil && s.windowJudges < c.windowMaxJudges;
  }

  function canChimeIn(s, t) {
    return s.windowReplies < c.windowMaxReplies && t - s.lastReplyAt >= c.windowCooldownMs;
  }

  function schedule(chatId, job) {
    const s = st(chatId);
    const t = now();
    const [lo, hi] = c.delayMs;
    const cooldown = c.cooldownMs;
    const delay = t - job.firstAt >= c.maxDebounceMs ? 0 : lo + Math.floor(random() * (hi - lo + 1));
    let fireAt = t + delay;
    // 同一個人又補了一句：等他安靜 burstQuietMs（看他還有沒有要補），從他第一則起最多等 burstMaxMs
    if (job.burst) fireAt = Math.max(fireAt, Math.min(t + c.burstQuietMs, (job.burstAt ?? t) + c.burstMaxMs));
    fireAt = Math.max(fireAt, s.lastReplyAt + cooldown);
    if (fireAt - job.receivedAt > c.maxWaitMs) {
      if (s.pending === job) s.pending = null;
      skip(chatId, job);
      return;
    }
    job.timer = setTimer(() => fire(chatId, job), fireAt - t);
  }

  function skip(chatId, job) {
    try { onSkip?.(chatId, job); } catch (err) { console.error(`[xiaoshuai] onSkip error: ${err.message}`); }
  }

  async function fire(chatId, job) {
    const s = st(chatId);
    if (s.pending !== job) return;
    if (!isEnabled(chatId) || !inHours()) { s.pending = null; return; }
    if (s.busy) {
      // 上一句還在想：1 秒後再看，超過 maxWait 就放棄
      if (now() + 1000 - job.receivedAt > c.maxWaitMs) { s.pending = null; skip(chatId, job); return; }
      job.timer = setTimer(() => fire(chatId, job), 1000);
      return;
    }
    s.pending = null;
    if (job.mode === 'window') {
      if (!job.judge && !windowOpen(s, now())) { skip(chatId, job); return; }
      s.windowJudges++;
    }
    s.busy = true;
    const fly = { job, cancelled: false, sent: false };
    s.inflight = fly;
    try {
      // 不確定是不是叫他的那句：判斷不是在跟他說話，就不插嘴
      const allowChimeIn = job.mode === 'window' ? !job.judge && canChimeIn(s, now()) : true;
      const r = await onFire(chatId, {
        mode: job.mode, replyToken: job.replyToken, trigger: job.trigger, transcript: s.buf.slice(), allowChimeIn,
        isCancelled: () => fly.cancelled,   // 同一個人補了話：這次的回答不要送
        markSent: () => { fly.sent = true; }, // 已經送出：之後補的話只回新的部分
        unmarkSent: () => { fly.sent = false; }, // 送出失敗：還原（送出前就先標了已送）
      });
      if (r?.replied) {
        const t = now();
        s.lastReplyAt = t;
        s.unmentioned = 0;
        if (job.mode === 'window' && !r.asMention) {
          s.windowReplies++;
        } else {
          // 被點名、語意判斷在跟小帥說話、冷場插話 → 重開視窗；單純插話不延長，避免聊個沒完
          s.windowUntil = t + c.windowMs;
          s.windowJudges = 0;
          s.windowReplies = 0;
        }
        if (r.text) observe(chatId, { name: '小帥', text: r.text, ts: t, self: true });
      }
    } catch (err) {
      console.error(`[xiaoshuai] fire error: ${err.message}`);
    } finally {
      s.busy = false;
      if (s.inflight === fly) s.inflight = null;
    }
  }

  /** 關掉時清掉計時與視窗（對話紀錄保留） */
  function reset(chatId) {
    const s = chats.get(chatId);
    if (!s) return;
    if (s.pending) clearTimer(s.pending.timer);
    s.pending = null;
    s.windowUntil = 0;
    s.windowJudges = 0;
    s.windowReplies = 0;
    s.unmentioned = 0;
  }

  function status(chatId) {
    const s = chats.get(chatId);
    const t = now();
    return {
      inHours: inHours(t),
      windowLeftMs: s ? Math.max(0, s.windowUntil - t) : 0,
      unmentioned: s?.unmentioned || 0,
      buffered: s?.buf.length || 0,
    };
  }

  return { observe, handle, reset, status, inHours, config: c, _state: st };
}
