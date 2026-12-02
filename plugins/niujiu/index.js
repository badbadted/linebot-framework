/**
 * 妞揪 Plugin — LINE BOT 整合
 *
 * 提供活動查詢、報名、個人活動列表等功能
 * Firebase Project: sipangzi003
 */

import { initFirestore, getActiveEvents, findEventByTitle, getPlatformStats, getUpcomingEventsWithParticipants, getParticipantsForEvents, getTomorrowEvents, addPendingRestaurant, findRestaurantByUrl, getUserByDisplayName, updateRestaurant, getPendingRestaurants, findDuplicateRestaurant } from './firestore.js';
import { initGemini, isGeminiReady, resolveAndEnrich, searchTextCandidates, enrichCandidate, buildMapsSearchUrl, verifyRestaurant, REPLY_BUDGET_MS } from './gemini.js';

const ADMIN_USER_ID = process.env.NJ_ADMIN_USER_ID || '';

let db = null;

// ── 格式化工具 ────────────────────────────────────────

function formatDate(timestamp) {
  if (!timestamp) return '未定';
  const d = typeof timestamp === 'number' ? new Date(timestamp)
    : timestamp.toDate ? timestamp.toDate()
    : new Date(timestamp);
  if (isNaN(d.getTime())) return '未定';
  return `${d.getMonth() + 1}/${d.getDate()}(${['日', '一', '二', '三', '四', '五', '六'][d.getDay()]})`;
}

function formatTimeRange(startTime, endTime) {
  if (!startTime) return '';
  if (endTime) return `${startTime}-${endTime}`;
  return startTime;
}

function formatEventStatus(status) {
  const map = {
    voting: '🗳️ 投票中',
    upcoming: '📅 即將開始',
    ongoing: '🎉 進行中',
    ended: '✅ 已結束',
    cancelled: '❌ 已取消',
    draft: '📝 草稿',
  };
  return map[status] || status;
}

function formatEventCard(event) {
  const lines = [];
  lines.push(`📌 ${event.title}`);
  lines.push(`狀態：${formatEventStatus(event.status)}`);
  if (event.startDate) {
    const time = formatTimeRange(event.startTime, event.endTime);
    lines.push(`日期：${formatDate(event.startDate)}${time ? ' ' + time : ''}`);
  }
  if (event.location) lines.push(`地點：${event.location}`);
  if (event.maxParticipants) {
    lines.push(`人數：${event.currentParticipants || 0}/${event.maxParticipants}`);
  } else {
    lines.push(`已報名：${event.currentParticipants || 0} 人`);
  }
  if (event.feeMode && event.feeMode !== 'free') {
    lines.push(`費用：${event.feeAmount ? `$${event.feeAmount}` : '見說明'}`);
  }
  return lines.join('\n');
}

// ── 指令處理 ────────────────────────────────────────

/**
 * /nj — 列出近期活動
 * handler 簽名：(match, ctx) => string
 */
async function handleList(match, ctx) {
  try {
    const events = await getActiveEvents(db, 5);

    if (events.length === 0) {
      return '目前沒有進行中的活動 🎈\n有新活動時會通知你！';
    }

    // 批次查詢所有活動的參加名單
    const eventIds = events.map(e => e.id);
    const participantsMap = await getParticipantsForEvents(db, eventIds);

    const lines = ['🎯 本週活動：', ''];
    events.forEach((event, i) => {
      lines.push(`${i + 1}. ${event.title}`);
      const date = formatDate(event.startDate);
      const time = formatTimeRange(event.startTime, event.endTime);
      const dateTime = time ? `${date} ${time}` : date;
      lines.push(`   ${formatEventStatus(event.status)} | ${dateTime}`);
      if (event.location) lines.push(`   📍 ${event.location}`);

      // 參加名單
      const participants = participantsMap.get(event.id) || [];
      if (participants.length > 0) {
        const totalAdults = participants.reduce((s, p) => s + p.adults, 0);
        const totalKids = participants.reduce((s, p) => s + p.kids, 0);
        lines.push(`   👥 ${participants.length} 組（大人 ${totalAdults} / 小孩 ${totalKids}）`);
        for (const p of participants) {
          const parts = [];
          if (p.adults) parts.push(`大${p.adults}`);
          if (p.kids) parts.push(`小${p.kids}`);
          const count = parts.length > 0 ? ` (${parts.join('+')})` : '';
          const note = p.note ? ` 📝${p.note}` : '';
          lines.push(`      • ${p.userName}${count}${note}`);
        }
      } else {
        lines.push(`   👥 尚無人報名`);
      }
      lines.push('');
    });

    return lines.join('\n').trimEnd();
  } catch (err) {
    console.error('[niujiu] handleList error:', err);
    return '⚠️ 查詢活動時發生錯誤，請稍後再試';
  }
}

/**
 * /nj_info <活動名稱> — 查看活動詳情
 */
async function handleInfo(match, ctx) {
  const keyword = match[1]?.trim();
  if (!keyword) {
    return '請輸入活動名稱\n範例：/nj_info 親子露營';
  }

  try {
    const event = await findEventByTitle(db, keyword);
    if (!event) {
      return `找不到「${keyword}」相關活動 🤔\n輸入 /nj 查看目前活動列表`;
    }

    const lines = [formatEventCard(event)];

    if (event.description) {
      const desc = event.description.length > 100
        ? event.description.substring(0, 100) + '...'
        : event.description;
      lines.push('');
      lines.push(`📝 ${desc}`);
    }

    if (event.tags && event.tags.length > 0) {
      lines.push('');
      lines.push(`🏷️ ${event.tags.join(' ')}`);
    }

    // 報名提示
    if (['voting', 'upcoming'].includes(event.status)) {
      lines.push('');
      lines.push(`👉 輸入 /nj_join ${event.title} 報名參加`);
    }

    return lines.join('\n');
  } catch (err) {
    console.error('[niujiu] handleInfo error:', err);
    return '⚠️ 查詢活動詳情時發生錯誤，請稍後再試';
  }
}

/**
 * /nj_stats — 平台統計（管理員）
 */
async function handleStats(match, ctx) {
  try {
    const stats = await getPlatformStats(db);

    const lines = [
      '📊 妞揪平台統計',
      '',
      `活動總數：${stats.totalEvents}`,
      `進行中：${stats.activeEvents}`,
      `註冊會員：${stats.totalUsers}`,
      '',
      '📈 近 30 天',
      `新活動：${stats.monthlyNewEvents}`,
      `新會員：${stats.monthlyNewUsers}`,
    ];

    return lines.join('\n');
  } catch (err) {
    console.error('[niujiu] handleStats error:', err);
    return '⚠️ 查詢統計時發生錯誤，請稍後再試';
  }
}

function alreadyRecordedReply(existing) {
  const name = existing.name || '（解析中）';
  return `這間已經記錄過了 😋\n📍 ${name}${existing.area ? `（${existing.area}）` : ''}`;
}

/** 文字找到多家時，等使用者選的候選清單；key = 群組:使用者，只有發問的人能選 */
const pendingFoodChoices = new Map();
const FOOD_CHOICE_TTL_MS = 10 * 60_000;

function foodChoiceKey(rctx) {
  return `${rctx.groupId || rctx.roomId || 'dm'}:${rctx.userId}`;
}

/** 依字元（含 emoji）截斷，超過補「…」 */
function truncate(s, max) {
  const chars = Array.from(s || '');
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** 幾個店名共同的開頭「詞」（只切在空白處），如「鼎泰豐 信義店」「鼎泰豐 101店」→「鼎泰豐 」 */
function commonLeadingWords(names) {
  if (names.length < 2) return '';
  const chars = names.map(n => Array.from(n));
  let len = 0;
  while (chars.every(c => len < c.length && c[len] === chars[0][len])) len++;
  const shared = chars[0].slice(0, len).join('');
  const cut = shared.lastIndexOf(' ');
  return cut >= 0 ? shared.slice(0, cut + 1) : '';
}

/**
 * 快速回覆按鈕文字（LINE 上限 20 字）：地區不重複就顯示地區；
 * 同地區有多家或沒有地區時改顯示店名，並去掉同地區幾家共同的開頭詞，讓差異留在 20 字內
 */
export function choiceLabels(candidates) {
  const count = new Map();
  for (const c of candidates) if (c.area) count.set(c.area, (count.get(c.area) || 0) + 1);
  return candidates.map((c, i) => {
    if (c.area && count.get(c.area) === 1) return truncate(`${i + 1} ${c.area}`, 20);
    const group = candidates.filter(o => o.area === c.area).map(o => o.name);
    const name = c.name.slice(commonLeadingWords(group).length) || c.name;
    return truncate(`${i + 1} ${name}`, 20);
  });
}

/**
 * /美食 <店名 地區> — 沒有連結時，用文字找 Google Maps 上的店
 * 只找到一家就直接加入；多家時列出地點，讓使用者用快速回覆按鈕選
 */
// ── 存檔後背景複查（不擋回覆、不推播；結果寫回那筆資料） ──

const sameAddress = (a, b) => {
  const k = (s) => String(s || '').normalize('NFKC').replace(/県/g, '縣').replace(/[\s,，、。.\-‐ー－〒]/g, '');
  return !!k(a) && k(a) === k(b);
};

/**
 * 背景上網複查店名地址：≥2 個來源一致且跟記錄不同才更正地址；結果記在 addressVerified／verifyNote
 * @param {object} opt.mapsSearch - 這筆的 Google Maps 連結是用店名＋地址組的搜尋連結，地址更正時一起重組
 */
function verifyLater(docId, fields, { mapsSearch = false } = {}) {
  if (!isGeminiReady() || !fields?.name) return;
  setImmediate(async () => {
    try {
      const v = await verifyRestaurant(fields);
      const update = { addressVerified: v.verified, verifyNote: v.note || (v.verified ? '' : '查不到兩個以上一致的來源'), verifiedAt: Date.now() };
      const fix = v.verified && v.address && !sameAddress(v.address, fields.address);
      if (fix) {
        update.address = v.address;
        if (v.area) update.area = v.area;
        if (mapsSearch) update.googleMapsUrl = buildMapsSearchUrl(fields.name, v.address);
      }
      await updateRestaurant(db, docId, update);
      console.log(`[niujiu-verify] ${fields.name}：${fix ? `地址更正「${fields.address || '（無）'}」→「${v.address}」` : v.verified ? '地址正確' : '無法確認'}（${v.sources} 個來源）${v.note ? '｜' + v.note : ''}`);
    } catch (err) {
      console.error(`[niujiu-verify] ${fields.name} 複查失敗：${err.message}`);
    }
  });
}

async function addFoodByText(query, profile, choiceKey) {
  // 找店與補資訊共用同一個回覆期限（見 gemini.js REPLY_BUDGET_MS）
  const deadline = Date.now() + REPLY_BUDGET_MS;
  let candidates;
  try {
    candidates = await searchTextCandidates(query);
  } catch (err) {
    console.error('[niujiu] text search error:', err.message);
    return '❌ 搜尋失敗，請稍後再試';
  }
  if (candidates.length === 0) {
    return `❌ 在 Google Maps 找不到「${query}」\n可以加上地區再試，例如：/美食 店名 台南`;
  }
  if (candidates.length === 1) return addFoodCandidate(candidates[0], profile, deadline);

  const now = Date.now();
  for (const [key, entry] of pendingFoodChoices) {
    if (entry.expiresAt < now) pendingFoodChoices.delete(key);
  }
  pendingFoodChoices.set(choiceKey, { candidates, profile, expiresAt: now + FOOD_CHOICE_TTL_MS });

  // 版面精簡：標題一行＋每家一行（店名｜地區），選擇放快速回覆按鈕
  const lines = [`找到 ${candidates.length} 家「${truncate(query, 12)}」，要加哪家？`];
  candidates.forEach((c, i) => {
    lines.push(`${i + 1}. ${truncate(c.name, 18)}｜${truncate(c.area || c.address || '地點不明', 12)}`);
  });
  // 群組裡任何人再傳訊息，快速回覆按鈕就會消失，要告訴使用者還能打字選
  lines.push('點下方按鈕，或輸入 /美食選 編號');
  const labels = choiceLabels(candidates);
  return {
    type: 'text',
    text: lines.join('\n'),
    quickReply: {
      items: candidates.map((c, i) => ({
        type: 'action',
        action: { type: 'message', label: labels[i], text: `/美食選 ${i + 1}` },
      })),
    },
  };
}

/**
 * 加入一家候選店：先判斷重複，再補資訊寫入
 * deadline：與找店同一趟回覆時傳入；/美食選 是新訊息、有新的回覆期限，不用傳
 */
async function addFoodCandidate(candidate, profile, deadline) {
  const existing = await findDuplicateRestaurant(db, candidate);
  if (existing) return alreadyRecordedReply(existing);

  const result = await enrichCandidate(candidate, deadline);
  const mapsUrl = buildMapsSearchUrl(result.name, result.address);
  const { status, ...fields } = result;
  const docId = await addPendingRestaurant(db, mapsUrl, profile);
  await updateRestaurant(db, docId, { ...fields, status: 'resolved' });
  verifyLater(docId, fields, { mapsSearch: true });

  const parts = [`✅ 已新增：${result.name}`];
  if (result.address || result.area) parts.push(`📍 ${result.address || result.area}`);
  if (result.googleRating) parts.push(`⭐ ${result.googleRating}`);
  if (result.priceDetail) parts.push(`💰 ${result.priceDetail}`);
  parts.push(`🗺️ ${mapsUrl}`);
  parts.push('🔎 地址稍後會自動上網複查，有錯會自己更正');
  return parts.join('\n');
}

/** /美食選 <編號> — 從文字搜尋的候選清單選一家加入 */
async function chooseFoodCandidate(match, rctx) {
  const key = foodChoiceKey(rctx);
  const entry = pendingFoodChoices.get(key);
  const now = Date.now();
  if (!entry || entry.expiresAt < now) {
    pendingFoodChoices.delete(key);
    // 群組裡的按鈕所有人都按得到：點到別人的清單時說清楚，不要讓人以為壞了
    // （私訊的 key 都以 dm: 開頭，不能拿來比對別人的清單）
    const room = rctx.groupId || rctx.roomId;
    if (room) {
      const other = [...pendingFoodChoices.entries()]
        .find(([k, e]) => k.startsWith(`${room}:`) && e.expiresAt >= now);
      if (other) {
        const asker = other[1].profile.displayName;
        return `只有${asker ? ` ${asker} ` : '發問的人'}可以選這份清單\n想加別家請自己用 /美食 搜尋`;
      }
    }
    return '找不到待選清單（10 分鐘內有效），請重新用 /美食 搜尋';
  }
  const candidate = entry.candidates[Number(match[1]) - 1];
  if (!candidate) return `請選 1–${entry.candidates.length}`;

  pendingFoodChoices.delete(key);
  try {
    return await addFoodCandidate(candidate, entry.profile);
  } catch (err) {
    console.error('[niujiu] food choose error:', err);
    return '⚠️ 加入失敗，請稍後再試';
  }
}

// ── 排程：活動提醒推播 ──────────────────────────────────

/**
 * 查詢未來 N 小時內的活動，推播摘要給管理員
 * 預設 24 小時，測試時可用 /nj_remind <hours> 指定
 */
async function remindUpcomingEvents({ lineApi, hours, replyUserId }) {
  const pushTo = replyUserId || ADMIN_USER_ID;
  if (!pushTo) {
    console.error('[niujiu] remind: 沒有設定 NJ_ADMIN_USER_ID，無法推播');
    return;
  }

  try {
    const lookAhead = hours || 24;
    const items = await getUpcomingEventsWithParticipants(db, lookAhead);

    if (items.length === 0) {
      const msg = `📭 未來 ${lookAhead} 小時沒有活動`;
      console.log(`[niujiu] remind: ${msg}`);
      if (replyUserId) return msg; // 指令呼叫時回傳文字
      await lineApi.push(pushTo, msg);
      return;
    }

    const lines = ['🔔 活動提醒', ''];
    for (const { event, userIds } of items) {
      const time = formatTimeRange(event.startTime, event.endTime);
      lines.push(`📌 ${event.title}`);
      lines.push(`📅 ${formatDate(event.startDate)}${time ? ' ' + time : ''}`);
      if (event.location) lines.push(`📍 ${event.location}`);
      lines.push(`👥 已報名 ${userIds.length} 人`);
      lines.push('');
    }

    const msg = lines.join('\n').trim();
    console.log(`[niujiu] remind: ${items.length} 個活動，推播給 ${pushTo.slice(0, 8)}...`);

    if (replyUserId) return msg; // 指令呼叫時直接回傳
    await lineApi.push(pushTo, msg);
  } catch (err) {
    console.error('[niujiu] remind error:', err);
  }
}

// ── 排程：明日活動提醒（晚上 8 點推播到群組）─────────────

const NOTIFY_GROUP_ID = process.env.NJ_NOTIFY_GROUP_ID || 'C4d42b6072ca86ea3596875949ad37675'; // 妞揪群組

/**
 * 通知妞揪群（2026-12-02 起預設不推播）：群組推播依人數扣額度（約 29 則／次，2026-11 一次就吃掉 15% 額度），
 * 改排進小帥的免費回覆，群裡下一個人講話時貼出；NJ_NOTIFY_MODE=push 可切回推播。
 */
async function notifyGroup(lineApi, text, keepMs, label) {
  if (process.env.NJ_NOTIFY_MODE === 'push') {
    return lineApi.push(NOTIFY_GROUP_ID, text, { source: `niujiu:${label}`, allowGroup: true });
  }
  try {
    const xs = await import('../xiaoshuai/index.js');
    const id = xs.queueFreeReply?.(NOTIFY_GROUP_ID, text, keepMs);
    if (id) { console.log(`[niujiu] ${label}：排進免費回覆（群裡有人講話就貼，最多等 ${Math.round(keepMs / 3600_000)} 小時）`); return; }
  } catch (err) {
    console.warn(`[niujiu] ${label}：排免費回覆失敗：${err.message}`);
  }
  console.warn(`[niujiu] ${label}：小帥沒載入，沒排進回覆，也不推播（免得一次扣約 29 則）`);
}

/** 從現在到「明天 hh:mm」（取最早的活動開始時間；沒有就明天中午）的毫秒數，至少 1 小時 */
export function keepUntilTomorrow(startTimes = [], now = new Date()) {
  const mins = startTimes.map(t => /^(\d{1,2}):(\d{2})/.exec(String(t || ''))).filter(Boolean).map(m => Number(m[1]) * 60 + Number(m[2]));
  const at = mins.length ? Math.min(...mins) : 12 * 60;
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(Math.floor(at / 60), at % 60, 0, 0);
  return Math.max(3600_000, d.getTime() - now.getTime());
}

async function remindTomorrowEvents({ lineApi }) {
  try {
    const { active, cancelled } = await getTomorrowEvents(db);

    // 沒活動也沒取消就不推
    if (active.length === 0 && cancelled.length === 0) {
      console.log('[niujiu] tomorrow-remind: 明天沒有活動，不推播');
      return;
    }

    const lines = ['📅 明日活動提醒', ''];

    // 進行中的活動
    if (active.length > 0) {
      active.forEach((item, i) => {
        const { event, participantCount } = item;
        const time = formatTimeRange(event.startTime, event.endTime);
        lines.push(`${i + 1}. ${event.title}`);
        const parts = [];
        if (time) parts.push(`🕐 ${time}`);
        if (event.location) parts.push(`📍 ${event.location}`);
        lines.push(`   ${parts.join(' | ')}`);
        lines.push(`   👥 ${participantCount} 組報名`);
        lines.push('');
      });
    }

    // 已取消的活動
    if (cancelled.length > 0) {
      lines.push('──── 已取消 ────');
      for (const event of cancelled) {
        const time = formatTimeRange(event.startTime, event.endTime);
        lines.push(`❌ ${event.title}`);
        if (time) lines.push(`   🕐 ${time}`);
        if (event.cancelReason) lines.push(`   原因：${event.cancelReason}`);
        lines.push('');
      }
    }

    const msg = lines.join('\n').trimEnd();
    console.log(`[niujiu] tomorrow-remind: ${active.length} 活動 + ${cancelled.length} 取消`);

    await notifyGroup(lineApi, msg, keepUntilTomorrow(active.map(a => a.event.startTime)), 'tomorrow-remind');
  } catch (err) {
    console.error('[niujiu] tomorrow-remind error:', err);
  }
}

// ── Plugin 定義 ──────────────────────────────────────

export default {
  name: 'niujiu',
  helpText: `🍜 妞揪 使用說明

【活動】
　/nj　近期活動清單
　/nj_info <活動名>　活動詳情
　/nj_remind [小時]　即將到來的活動

【美食】
　/美食 <連結>　加入美食記錄
　Google Maps／IG／FB／部落格都行，AI 自動辨識餐廳
　/美食 <店名 地區>　沒有連結也行，找到多家會讓你選

每晚 8 點自動推播明日活動到妞揪群組
活動取消、即將額滿也會即時通知`,
  prefix: 'nj',
  description: '妞揪 — 親子活動揪團',
  version: '1.0.0',

  commands: [
    {
      name: 'list',
      command: 'list',
      describe: '/nj — 列出近期活動',
      handler: handleList,
      scope: 'all',
    },
    {
      name: 'info',
      command: 'info',
      pattern: /^(.+)/,
      describe: '/nj_info <活動名稱> — 查看活動詳情',
      handler: handleInfo,
      scope: 'all',
    },
    {
      name: 'stats',
      command: 'stats',
      describe: '/nj_stats — 平台統計（管理員）',
      handler: handleStats,
      scope: 'private',
    },
    {
      name: 'remind',
      command: 'remind',
      pattern: /^(\d+)?/,
      describe: '/nj_remind [小時] — 查看即將到來的活動提醒',
      handler: async (match, ctx) => {
        const hours = parseInt(match[1]) || 240;
        return await remindUpcomingEvents({ lineApi: ctx.lineApi, hours, replyUserId: ctx.userId });
      },
      scope: 'private',
    },
    {
      name: 'resolve',
      command: 'resolve',
      describe: '/nj_resolve — 批次解析所有 pending 餐廳（管理員）',
      handler: async (_match, ctx) => {
        if (!isGeminiReady()) {
          return '⚠️ 找店 AI 沒接上（需要 Luna）';
        }

        const pending = await getPendingRestaurants(db);
        if (pending.length === 0) {
          return '📋 沒有待解析的餐廳';
        }

        const lines = [`🔄 開始解析 ${pending.length} 筆...`];
        let ok = 0, fail = 0;

        for (const restaurant of pending) {
          const url = restaurant.googleMapsUrl?.trim();
          if (!url) {
            await updateRestaurant(db, restaurant.id, { status: 'failed' });
            fail++;
            continue;
          }

          try {
            const result = await resolveAndEnrich(url);
            if (result.status === 'resolved' && result.name) {
              const { status, ...fields } = result;
              await updateRestaurant(db, restaurant.id, { ...fields, status: 'resolved' });
              verifyLater(restaurant.id, fields);
              lines.push(`✓ ${result.name}`);
              ok++;
            } else {
              await updateRestaurant(db, restaurant.id, { status: 'failed' });
              lines.push(`✗ ${url.slice(0, 40)}...`);
              fail++;
            }
          } catch (err) {
            await updateRestaurant(db, restaurant.id, { status: 'failed' });
            lines.push(`✗ ${url.slice(0, 40)}... (${err.message})`);
            fail++;
          }

          // Rate limit
          await new Promise(r => setTimeout(r, 2000));
        }

        lines.push('');
        lines.push(`✅ ${ok} 成功 / ❌ ${fail} 失敗`);
        return lines.join('\n');
      },
      scope: 'private',
    },
  ],

  defaultCommand: 'list',

  schedules: [
    {
      name: 'niujiu-tomorrow-remind',
      cron: '0 20 * * *',  // 每天晚上 8 點
      handler: remindTomorrowEvents,
      describe: '明日活動提醒：晚上 8 點把明天的活動排進妞揪群的免費回覆（有人講話就貼）',
      pushTo: [
        { type: 'group', id: NOTIFY_GROUP_ID, label: '妞揪群組' },
      ],
    },
  ],

  async init(ctx) {
    const lineApi = ctx.lineApi;

    try {
      db = await initFirestore();
      console.log('[niujiu] Firestore 連線成功（sipangzi003）');
    } catch (err) {
      console.error('[niujiu] Firestore 連線失敗:', err.message);
      throw err;
    }

    // 找店 AI：Claude＋網路搜尋（經 Luna；沒接上就 fallback 到 pending 模式）
    initGemini(ctx.providers?.llm);

    // ── /美食 指令：加入美食記錄 ──
    const router = ctx.router;
    router.add(/^\/美食\s+(.+)$/i, async (match, rctx) => {
      const input = match[1].trim();
      const foodUrl = input.match(/(https?:\/\/\S+)/i)?.[1];
      if (!foodUrl && !isGeminiReady()) {
        return '目前只能用連結加入（文字搜尋需要找店 AI）\n範例：/美食 https://maps.app.goo.gl/xxxxx';
      }

      try {
        // 群組成員未加 BOT 好友時 getProfile 會 404 → 群組情境先用群組成員 profile
        // （回傳的是使用者本人 LINE 名稱，與妞揪 App 登入時存的 displayName 一致）
        let lineProfile = null;
        if (rctx.groupId) {
          try { lineProfile = await rctx.lineApi.getGroupMemberProfile(rctx.groupId, rctx.userId); } catch { /* fall through */ }
        }
        if (!lineProfile) {
          try { lineProfile = await rctx.lineApi.getProfile(rctx.userId); } catch { /* ignore */ }
        }
        const displayName = lineProfile?.displayName || '';
        const njUser = displayName ? await getUserByDisplayName(db, displayName) : null;
        if (!njUser) {
          return '請先登入妞揪 App 才能使用美食記錄功能 🔒';
        }

        const profile = {
          userId: njUser.id,
          displayName: njUser.displayName || displayName,
          pictureUrl: njUser.avatarUrl || lineProfile?.pictureUrl,
        };

        if (!foodUrl) {
          return await addFoodByText(input, profile, foodChoiceKey(rctx));
        }

        const existing = await findRestaurantByUrl(db, foodUrl);
        if (existing) return alreadyRecordedReply(existing);

        if (isGeminiReady()) {
          try {
            const result = await resolveAndEnrich(foodUrl);
            if (result.status === 'resolved' && result.name) {
              // 不同連結也可能是同一家店（重貼另一個短連結、先前用文字加過）
              const duplicate = await findDuplicateRestaurant(db, result);
              if (duplicate) return alreadyRecordedReply(duplicate);
              const { status, ...fields } = result;
              const docId = await addPendingRestaurant(db, foodUrl, profile);
              await updateRestaurant(db, docId, { ...fields, status: 'resolved' });
              verifyLater(docId, fields);
              const parts = [`✅ 已新增：${result.name}`];
              if (result.area) parts.push(`📍 ${result.area}`);
              if (result.googleRating) parts.push(`⭐ ${result.googleRating}`);
              if (result.priceDetail) parts.push(`💰 ${result.priceDetail}`);
              parts.push('🔎 地址稍後會自動上網複查，有錯會自己更正');
              return parts.join('\n');
            } else {
              return '❌ 無法辨識餐廳，請確認連結是否正確';
            }
          } catch (err) {
            console.error('[niujiu] resolve error:', err.message);
            return '❌ 辨識失敗，請稍後再試';
          }
        }

        const docId = await addPendingRestaurant(db, foodUrl, profile);
        return `已加入美食記錄 🍜\n店名與資訊稍後自動補上！\n（ID: ${docId.slice(0, 6)}）`;
      } catch (err) {
        console.error('[niujiu] handleFood error:', err);
        return '⚠️ 加入失敗，請稍後再試';
      }
    }, {
      type: 'query',
      name: 'food',
      plugin: 'niujiu',
      describe: '/美食 <連結或店名> — 加入美食記錄',
      scope: 'all',
    });

    router.add(/^\/美食選\s*([1-9])$/, chooseFoodCandidate, {
      type: 'query',
      name: 'food-choose',
      plugin: 'niujiu',
      describe: '/美食選 <編號> — 文字找到多家時選一家加入',
      scope: 'all',
    });

    // ── onSnapshot：即時監聽活動變更（取消通知 + 即將額滿通知）──
    const notifiedCancels = new Set();
    const notifiedAlmostFull = new Set(); // 每個活動只通知一次
    let isInitialSnapshot = true;

    db.collection('events').onSnapshot(snapshot => {
      if (isInitialSnapshot) {
        for (const doc of snapshot.docs) {
          const d = doc.data();
          if (d.status === 'cancelled') notifiedCancels.add(doc.id);
          // 已經快滿的不重複通知
          if (d.maxParticipants > 0 && d.currentParticipants >= d.maxParticipants - 1) {
            notifiedAlmostFull.add(doc.id);
          }
        }
        isInitialSnapshot = false;
        console.log(`[niujiu] onSnapshot ready, ${notifiedCancels.size} cancels, ${notifiedAlmostFull.size} almost-full tracked`);
        return;
      }

      for (const change of snapshot.docChanges()) {
        if (change.type !== 'modified') continue;
        const event = { id: change.doc.id, ...change.doc.data() };

        // ── 取消通知 ──
        if (event.status === 'cancelled' && !notifiedCancels.has(event.id)) {
          notifiedCancels.add(event.id);
          // 取參加者要查 participants collection（async），用 IIFE 不阻塞 snapshot 迴圈
          (async () => {
            const time = formatTimeRange(event.startTime, event.endTime);
            const lines = [
              '❌ 活動取消通知',
              '',
              `「${event.title}」已取消`,
            ];
            if (event.startDate) {
              lines.push(`原定時間：${formatDate(event.startDate)}${time ? ' ' + time : ''}`);
            }
            if (event.cancelReason) lines.push(`原因：${event.cancelReason}`);
            try {
              const ps = (await getParticipantsForEvents(db, [event.id])).get(event.id) || [];
              if (ps.length) {
                lines.push('', `已報名 ${ps.length} 組（請記得通知）：`);
                for (const p of ps) {
                  const cnt = [];
                  if (p.adults) cnt.push(`大${p.adults}`);
                  if (p.kids) cnt.push(`小${p.kids}`);
                  const c = cnt.length ? `（${cnt.join('/')}）` : '';
                  const note = p.note ? ` 📝${p.note}` : '';
                  lines.push(`• ${p.userName}${c}${note}`);
                }
              }
            } catch (err) {
              console.error(`[niujiu] cancel-notify participants: ${err.message}`);
            }
            console.log(`[niujiu] cancel-notify: ${event.title}`);
            try { await notifyGroup(lineApi, lines.join('\n'), 24 * 3600_000, 'cancel-notify'); }
            catch (err) { console.error(`[niujiu] cancel-notify error: ${err.message}`); }
          })();
        }

        // ── 即將額滿通知（剩 1 位或一次報名 +2 直接跳到額滿）──
        // 用 >= 而非 ===：報名一次 +2（大人+小孩）會從 max-2 跳到 max，跳過 max-1，
        // 嚴格相等會永遠不觸發。與上方 init 區的 >= max-1 判斷統一，並靠 notifiedAlmostFull 去重。
        if (event.maxParticipants > 0
          && event.currentParticipants >= event.maxParticipants - 1
          && !notifiedAlmostFull.has(event.id)
          && ['voting', 'upcoming', 'ongoing'].includes(event.status)) {
          notifiedAlmostFull.add(event.id);
          const time = formatTimeRange(event.startTime, event.endTime);
          const lines = [
            '🔥 即將額滿！',
            '',
            `「${event.title}」只剩 1 個名額`,
            `👥 ${event.currentParticipants}/${event.maxParticipants}`,
          ];
          if (event.startDate) {
            lines.push(`📅 ${formatDate(event.startDate)}${time ? ' ' + time : ''}`);
          }
          console.log(`[niujiu] almost-full: ${event.title} (${event.currentParticipants}/${event.maxParticipants})`);
          notifyGroup(lineApi, lines.join('\n'), 24 * 3600_000, 'almost-full').catch(err => {
            console.error(`[niujiu] almost-full error: ${err.message}`);
          });
        }
      }
    }, err => {
      console.error('[niujiu] onSnapshot error:', err.message);
    });
  },
};
