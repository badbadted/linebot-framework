/**
 * linebot-framework — 主入口
 *
 * 啟動流程：
 * 1. 讀取設定
 * 2. 初始化 Provider Registry（DB、LLM、Cache 等外接服務）
 * 3. 初始化核心模組（router, scheduler, line-api）
 * 4. 載入 plugins（傳入 providers）
 * 5. 啟動 Express server
 */

// 一定要第一個 import：之後所有 console 輸出都帶台灣時間（2026-12-02）
import { rotateLog } from './core/console-stamp.js';
import express from 'express';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createRouter } from './core/router.js';
import { idleAllowed, idleEvent, runIdleHooks } from './core/idle-reply.js';
import { createLineAPI } from './core/line-api.js';
import { attachReplyExtras } from './core/reply-extras.js';
import { attachPushGuard } from './core/push-guard.js';
import { createScheduler } from './core/scheduler.js';
import { createWebhookHandler } from './core/webhook.js';
import { createEventDedup } from './core/event-dedup.js';
import { loadPlugins } from './core/plugin-loader.js';
import { createProviderRegistry } from './core/provider-registry.js';
import { registerBuiltinProviders } from './providers/index.js';
import { createLogger } from './core/logger.js';
import { createApiAuth } from './core/api-auth.js';
import { createQuotaAlert } from './core/quota-alert.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// ── 讀取設定 ──────────────────────────────────────────
function loadConfig() {
  const configPath = resolve(ROOT, process.env.CONFIG || 'config/default.json');
  const config = JSON.parse(readFileSync(configPath, 'utf-8'));

  // 環境變數覆蓋（優先）
  return {
    line: {
      channelSecret: process.env.LINE_CHANNEL_SECRET || config.line?.channelSecret || '',
      channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN || config.line?.channelAccessToken || '',
    },
    server: {
      port: parseInt(process.env.PORT || config.server?.port || 3100, 10),
      webhookPath: config.server?.webhookPath || '/line/webhook',
    },
    plugins: {
      dir: resolve(ROOT, config.plugins?.dir || './plugins'),
      enabled: config.plugins?.enabled || [],
    },
    scheduler: {
      httpTrigger: config.scheduler?.httpTrigger !== false,
      httpPath: config.scheduler?.httpPath || '/api/cron',
    },
    providers: config.providers || {},
    apiAuth: config.server?.apiAuth || {},
  };
}

function loadGroupPermissions() {
  const groupsPath = resolve(ROOT, 'config/groups.json');
  try {
    const raw = JSON.parse(readFileSync(groupsPath, 'utf-8'));
    // 過濾掉 _doc, _example 等說明欄位
    const perms = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k.startsWith('_') && Array.isArray(v)) perms[k] = v;
    }
    return perms;
  } catch {
    return {};
  }
}

// ── 主程式 ────────────────────────────────────────────
async function main() {
  const config = loadConfig();

  // 初始化 Provider Registry
  const registry = createProviderRegistry();
  registerBuiltinProviders(registry);

  // 解析 providers config 中的相對路徑
  if (config.providers.db?.dir) {
    config.providers.db.dir = resolve(ROOT, config.providers.db.dir);
  }

  await registry.initFromConfig(config.providers);

  // 初始化核心
  // 所有回覆都經過 reply-extras：到期提醒等排著的東西併進下一次免費回覆，不推播
  const lineApi = attachReplyExtras(createLineAPI(config.line.channelAccessToken));
  // 推播記帳＋上限（2026-12-02）：每則推播記來源與扣幾則；群組大推播、每日、月底保留額度都會擋（見 core/push-guard.js）
  attachPushGuard(lineApi, {
    db: registry.get('db')?.getDatabase('_system') || null,
    isAdminTarget: (to) => isAdmin(to), // isAdmin 宣告在後面，推播時才取值
  });
  const router = createRouter();
  const scheduler = createScheduler({ lineApi });

  // 群組權限：從 config/groups.json 載入，預設全關
  const groupPerms = loadGroupPermissions();
  if (Object.keys(groupPerms).length > 0) {
    router.setGroupPermissions(groupPerms);
  }
  const dataDir = config.providers.db?.dir || resolve(ROOT, './data');
  const logger = createLogger(dataDir);

  // 載入 plugins（傳入所有 providers）
  const pluginHooks = { groupText: [], unmatched: [], privateText: [], postback: [], announce: [], idleReply: [], http: [] };
  const loaded = await loadPlugins(config.plugins.dir, {
    router,
    scheduler,
    lineApi,
    providers: registry,
    enabledList: config.plugins.enabled,
    isAdmin: (uid) => isAdmin(uid), // isAdmin 宣告在後面，包一層延後取值
    hooks: pluginHooks,
  });

  // Express
  const app = express();

  // 對外公開的 plugin 路由（/x/*）：body 上限 16KB，比全域的早解析（解析過的請求全域那個會跳過）
  app.use('/x', express.json({ limit: '16kb' }));

  // rawBody 保留（LINE 簽章驗證需要）
  app.use(express.json({
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }));

  // Dashboard 靜態頁面（/public/dashboard.html）
  app.use('/public', express.static(resolve(ROOT, 'public')));
  app.get('/dashboard', (_req, res) => res.redirect('/public/dashboard.html'));

  // Plugin 對外公開的路由（/x/<plugin>/…）：不經 /api 的管理驗證，plugin 自己驗身分（例如小帥行事曆用 LINE 登入）
  for (const h of pluginHooks.http) {
    const r = express.Router();
    try { h.fn(r); app.use(`/x/${h.plugin}`, r); } catch (err) { console.error(`[linebot-framework] ${h.plugin} 的 http 路由掛不上：${err.message}`); }
  }

  // API 驗證：保護 /api/* 管理端點（webhook 路徑不受限）
  const apiAuth = createApiAuth(config.apiAuth);
  app.use('/api', apiAuth);

  // 系統指令：/groupid — 回覆當前群組 ID（方便加白名單）
  router.add(/^\/groupid$/i, async (_match, ctx) => {
    if (ctx.groupId) {
      return `群組 ID：\n${ctx.groupId}\n\n請將此 ID 加入 config/groups.json`;
    }
    return `這是私訊，沒有群組 ID。\n你的 userId：${ctx.userId}`;
  }, {
    type: 'query',
    name: 'groupid',
    plugin: '_system',
    describe: '/groupid — 查詢群組 ID',
    scope: 'all',
  });

  // 系統指令：/radar — 即時雷達回波圖（中央氣象署）
  router.add(/^\/雷達$/i, async (_match, _ctx) => {
    // 加 timestamp 避免 LINE 快取舊圖
    const ts = Date.now();
    const radarUrl = `https://www.cwa.gov.tw/Data/radar/CV1_TW_3600.png?t=${ts}`;
    return {
      type: 'image',
      originalContentUrl: radarUrl,
      previewImageUrl: radarUrl,
    };
  }, {
    type: 'query',
    name: 'radar',
    plugin: '_system',
    describe: '/雷達 — 即時雷達回波圖',
    scope: 'all',
  });

  // ── 管理員權限（config/admin.json）+ 群組開通指令 ──────
  const adminPath = resolve(ROOT, 'config/admin.json');
  function loadAdmins() {
    try {
      const raw = JSON.parse(readFileSync(adminPath, 'utf-8'));
      return Array.isArray(raw.adminUserIds) ? raw.adminUserIds : [];
    } catch { return []; }
  }
  let adminUserIds = loadAdmins();
  const isAdmin = (uid) => adminUserIds.includes(uid);

  // ── 私訊白名單（config/allowlist.json）——預設全擋，管理員＋核可者才能私訊 ──
  const allowPath = resolve(ROOT, 'config/allowlist.json');
  function loadAllowExplicit() {
    try {
      const raw = JSON.parse(readFileSync(allowPath, 'utf-8'));
      return Array.isArray(raw.allowedUserIds) ? raw.allowedUserIds : [];
    } catch { return []; }
  }
  // 管理員永遠在白名單內
  const allowSet = new Set([...adminUserIds, ...loadAllowExplicit()]);
  function saveAllowlist() {
    const explicit = [...allowSet].filter(id => !adminUserIds.includes(id));
    writeFileSync(allowPath, JSON.stringify({ allowedUserIds: explicit }, null, 2) + '\n');
  }

  // ── 好友追蹤（follow/unfollow → data/_followers.db） ──
  const followersDb = registry.get('db')?.getDatabase('_followers') || null;
  if (followersDb) {
    followersDb.exec(`
      CREATE TABLE IF NOT EXISTS followers (
        user_id TEXT PRIMARY KEY,
        display_name TEXT,
        status TEXT DEFAULT 'active',
        followed_at TEXT,
        unfollowed_at TEXT
      )
    `);
    followersDb.exec(`
      CREATE TABLE IF NOT EXISTS bot_groups (
        group_id TEXT PRIMARY KEY,
        group_name TEXT,
        status TEXT DEFAULT 'active',
        joined_at TEXT,
        left_at TEXT
      )
    `);
  }
  async function recordFollow(userId) {
    if (!followersDb) return;
    let name = '';
    try { const p = await lineApi.getProfile(userId); name = p?.displayName || ''; } catch { /* 拿不到名字就空著 */ }
    followersDb.run(
      `INSERT INTO followers (user_id, display_name, status, followed_at)
       VALUES (?, ?, 'active', datetime('now','+8 hours'))
       ON CONFLICT(user_id) DO UPDATE SET status='active', display_name=excluded.display_name,
         followed_at=excluded.followed_at, unfollowed_at=NULL`,
      userId, name
    );
    console.log(`[followers] +follow ${userId.slice(0, 10)} ${name}`);
  }
  function recordUnfollow(userId) {
    if (!followersDb) return;
    followersDb.run(
      `INSERT INTO followers (user_id, status, unfollowed_at)
       VALUES (?, 'blocked', datetime('now','+8 hours'))
       ON CONFLICT(user_id) DO UPDATE SET status='blocked', unfollowed_at=datetime('now','+8 hours')`,
      userId
    );
    console.log(`[followers] -unfollow ${userId.slice(0, 10)}`);
  }

  // 通知所有管理員
  async function notifyAdmins(text) {
    for (const uid of adminUserIds) {
      try { await lineApi.push(uid, text); } catch (err) { console.error(`[notify] ${err.message}`); }
    }
  }
  // bot 被加入群組
  async function onBotJoin(groupId) {
    let name = '';
    try { const s = await lineApi.getGroupSummary(groupId); name = s?.groupName || ''; } catch { /* ignore */ }
    if (followersDb) followersDb.run(
      `INSERT INTO bot_groups (group_id, group_name, status, joined_at)
       VALUES (?, ?, 'active', datetime('now','+8 hours'))
       ON CONFLICT(group_id) DO UPDATE SET status='active', group_name=excluded.group_name, joined_at=excluded.joined_at, left_at=NULL`,
      groupId, name
    );
    const opened = (groupPerms[groupId] || []).length > 0;
    console.log(`[groups] +join ${groupId} ${name}`);
    await notifyAdmins(`⚠️ Bot 被加入新群組\n${name || '(未命名)'}\n${groupId}\n${opened ? '（此群已有開通功能）' : '目前未開通任何功能'}\n不需要可：/離開群組 ${groupId}`);
  }
  // bot 被移出群組
  async function onBotLeave(groupId) {
    if (followersDb) followersDb.run(
      `INSERT INTO bot_groups (group_id, status, left_at) VALUES (?, 'left', datetime('now','+8 hours'))
       ON CONFLICT(group_id) DO UPDATE SET status='left', left_at=datetime('now','+8 hours')`,
      groupId
    );
    console.log(`[groups] -leave ${groupId}`);
    await notifyAdmins(`👋 Bot 已離開群組\n${groupId}`);
  }

  // 已知群組集合（避免重複通知）：已記錄的 + 已開通的
  const knownGroups = new Set();
  if (followersDb) for (const r of followersDb.all('SELECT group_id FROM bot_groups')) knownGroups.add(r.group_id);
  for (const gid of Object.keys(groupPerms)) knownGroups.add(gid);
  // 背景補登已開通群組的名稱（不阻塞、不通知）
  (async () => {
    for (const gid of Object.keys(groupPerms)) {
      try {
        const s = await lineApi.getGroupSummary(gid);
        followersDb?.run(
          `INSERT INTO bot_groups (group_id, group_name, status, joined_at) VALUES (?, ?, 'active', datetime('now','+8 hours'))
           ON CONFLICT(group_id) DO UPDATE SET group_name=excluded.group_name, status='active'`,
          gid, s?.groupName || ''
        );
      } catch { /* ignore */ }
    }
  })();
  // 延遲發現：收到未知群組的訊息 → 登記 + 通知
  async function onChatSeen(chatId) {
    if (!chatId || knownGroups.has(chatId)) return;
    knownGroups.add(chatId);
    let name = '';
    try { const s = await lineApi.getGroupSummary(chatId); name = s?.groupName || ''; } catch { /* ignore */ }
    if (followersDb) followersDb.run(
      `INSERT INTO bot_groups (group_id, group_name, status, joined_at) VALUES (?, ?, 'active', datetime('now','+8 hours'))
       ON CONFLICT(group_id) DO UPDATE SET group_name=excluded.group_name, status='active'`,
      chatId, name
    );
    const opened = (groupPerms[chatId] || []).length > 0;
    console.log(`[groups] discovered ${chatId} ${name}`);
    await notifyAdmins(`🔍 發現 bot 在未記錄的群組（有人使用）\n${name || '(未命名)'}\n${chatId}\n${opened ? '（已開通）' : '⚠️ 未開通'}\n不需要可：/離開群組 ${chatId}`);
  }

  // 可開通的功能：已載入的 plugin + 虛擬 _llm 對話權限
  const openablePlugins = new Set([...loaded, '_llm']);

  // 把某群組權限寫回 config/groups.json（保留 _name/_doc 等說明欄位）
  const groupsPath = resolve(ROOT, 'config/groups.json');
  function persistGroupPerms(groupId, plugins) {
    let raw = {};
    try { raw = JSON.parse(readFileSync(groupsPath, 'utf-8')); } catch { /* 新檔 */ }
    raw[groupId] = plugins;
    writeFileSync(groupsPath, JSON.stringify(raw, null, 2) + '\n');
  }

  // /設為管理員 — 首次認領（限私訊、限尚無管理員）
  router.add(/^\/設為管理員$/i, async (_match, ctx) => {
    if (ctx.groupId) return '請私訊我使用此指令';
    if (adminUserIds.length > 0) {
      return isAdmin(ctx.userId) ? '你已經是管理員了 ✅' : '管理員已設定，無法重複認領';
    }
    adminUserIds = [ctx.userId];
    writeFileSync(adminPath, JSON.stringify({ adminUserIds }, null, 2) + '\n');
    console.log(`[admin] claimed by ${ctx.userId}`);
    return '✅ 你已成為管理員\n之後可在任何群組打 /開通 <功能> 開放使用';
  }, { type: 'query', name: 'claim-admin', plugin: '_system', scope: 'all' });

  // /權限 — 查看當前群組已開放的功能
  router.add(/^\/權限$/i, async (_match, ctx) => {
    if (!ctx.groupId) return '私訊不受限，所有功能都能用';
    const cur = groupPerms[ctx.groupId] || [];
    if (!cur.length) return '本群尚未開放任何功能\n管理員可用 /開通 <功能> 開放';
    return `本群已開放：\n${cur.join('、')}`;
  }, { type: 'query', name: 'list-perms', plugin: '_system', describe: '/權限 — 查看本群開放的功能', scope: 'all' });

  // /開通 <功能...> — 管理員在群組開放功能（即時生效 + 寫回 groups.json）
  router.add(/^\/開通\s*(.+)$/i, async (match, ctx) => {
    if (!ctx.groupId) return '請在要開通的群組裡使用此指令';
    if (!isAdmin(ctx.userId)) {
      console.log(`[admin] /開通 denied for ${ctx.userId}`);
      return adminUserIds.length === 0
        ? '⛔ 尚未設定管理員\n請先私訊我打 /設為管理員 認領'
        : '⛔ 僅管理員可用';
    }
    const want = match[1].trim().toLowerCase().split(/\s+/);
    const valid = want.filter(p => openablePlugins.has(p));
    const invalid = want.filter(p => !openablePlugins.has(p));
    if (!valid.length) return `沒有可開通的功能\n可用：${[...openablePlugins].join('、')}`;
    const cur = new Set(groupPerms[ctx.groupId] || []);
    valid.forEach(p => cur.add(p));
    groupPerms[ctx.groupId] = [...cur];
    router.setGroupPermissions(groupPerms);
    persistGroupPerms(ctx.groupId, groupPerms[ctx.groupId]);
    const lines = [`✅ 已開通：${valid.join('、')}`];
    if (invalid.length) lines.push(`⚠️ 略過未知功能：${invalid.join('、')}`);
    lines.push(`本群現可用：${groupPerms[ctx.groupId].join('、')}`);
    return lines.join('\n');
  }, { type: 'query', name: 'open-plugin', plugin: '_system', describe: '/開通 <功能> — （管理員）開放功能到本群', scope: 'all' });

  // /關閉 <功能...> — 管理員移除群組功能
  router.add(/^\/關閉\s*(.+)$/i, async (match, ctx) => {
    if (!ctx.groupId) return '請在要關閉的群組裡使用此指令';
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    const want = match[1].trim().toLowerCase().split(/\s+/);
    const cur = new Set(groupPerms[ctx.groupId] || []);
    const removed = want.filter(p => cur.has(p));
    removed.forEach(p => cur.delete(p));
    groupPerms[ctx.groupId] = [...cur];
    router.setGroupPermissions(groupPerms);
    persistGroupPerms(ctx.groupId, groupPerms[ctx.groupId]);
    if (!removed.length) return '本群沒有這些功能可關閉';
    return `🗑️ 已關閉：${removed.join('、')}\n本群現可用：${groupPerms[ctx.groupId].join('、') || '（無）'}`;
  }, { type: 'query', name: 'close-plugin', plugin: '_system', describe: '/關閉 <功能> — （管理員）移除本群功能', scope: 'all' });

  // /廣播 <內容> — 透過 Mac mini 本機 Luna → GPT-SoVITS TTS 語音廣播（管理員）
  const TTS_URL = 'http://127.0.0.1:18797/api/notify/tts';
  router.add(/^\/廣播\s+(.+)$/i, async (match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    let text = match[1].trim();
    // CosyVoice 對極短純內容常生不出音訊（0 片段），且極短音訊易被硬體暖機截頭聽不到。
    // 太短就加「廣播，」前導詞墊足音素；再確保結尾標點。
    if (text && [...text].length < 6) text = '廣播，' + text;
    if (text && !/[。！？!?～~.…、，,]$/.test(text)) text += '。';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(TTS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: ctrl.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.ok) return `🔊 已廣播：${text}`;
      return `⚠️ 廣播失敗（HTTP ${res.status}${body.error ? ' ' + body.error : ''}）`;
    } catch (err) {
      console.error(`[broadcast] error: ${err.message}`);
      const reason = err.name === 'AbortError' ? 'PC 無回應（逾時）' : err.message;
      return `⚠️ 廣播失敗：${reason}\n（確認 Mac mini 的 Luna 與 tts-engine 有在跑）`;
    } finally {
      clearTimeout(timer);
    }
  }, { type: 'query', name: 'broadcast', plugin: '_system', describe: '/廣播 <內容> — （管理員）管家廣播', scope: 'all' });

  // /私訊開通 <userId> — 核可某人可私訊（管理員）
  router.add(/^\/私訊開通\s+(.+)$/i, async (match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    const id = match[1].trim();
    if (!/^U[0-9a-fA-F]{32}$/.test(id)) return '請給正確的 LINE userId（U 開頭共 33 碼）';
    allowSet.add(id);
    saveAllowlist();
    return `✅ 已開通私訊：${id.slice(0, 12)}…\n此人現在可在私訊使用 bot`;
  }, { type: 'query', name: 'allow-add', plugin: '_system', describe: '/私訊開通 <userId> — （管理員）核可某人私訊', scope: 'all' });

  // /私訊關閉 <userId> — 移除私訊核可（管理員）
  router.add(/^\/私訊關閉\s+(.+)$/i, async (match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    const id = match[1].trim();
    if (adminUserIds.includes(id)) return '管理員不可移除';
    if (!allowSet.delete(id)) return '此 userId 不在白名單';
    saveAllowlist();
    return `🗑️ 已移除私訊核可：${id.slice(0, 12)}…`;
  }, { type: 'query', name: 'allow-del', plugin: '_system', describe: '/私訊關閉 <userId> — （管理員）移除私訊核可', scope: 'all' });

  // /私訊名單 — 查看可私訊名單（管理員）
  router.add(/^\/私訊名單$/i, async (_match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    const ids = [...allowSet];
    const lines = [`👥 可私訊名單（${ids.length}）`];
    for (const id of ids) lines.push(`· ${id.slice(0, 12)}…${adminUserIds.includes(id) ? '（管理員）' : ''}`);
    return lines.join('\n');
  }, { type: 'query', name: 'allow-list', plugin: '_system', describe: '/私訊名單 — （管理員）查看可私訊名單', scope: 'all' });

  // /好友 — 好友/封鎖統計（管理員）
  router.add(/^\/好友$/i, async (_match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    if (!followersDb) return '未啟用好友追蹤';
    const active = followersDb.get(`SELECT COUNT(*) c FROM followers WHERE status='active'`).c;
    const blocked = followersDb.get(`SELECT COUNT(*) c FROM followers WHERE status='blocked'`).c;
    const recent = followersDb.all(`SELECT display_name, status FROM followers ORDER BY followed_at DESC LIMIT 20`);
    const lines = [`👥 好友追蹤`, `現有好友 ${active}　已封鎖 ${blocked}`];
    if (recent.length) {
      lines.push('────────────');
      for (const f of recent) lines.push(`${f.status === 'active' ? '🟢' : '🔴'} ${f.display_name || '(無名)'}`);
    }
    lines.push('', '※ 從啟用追蹤後加入的才會記錄');
    return lines.join('\n');
  }, { type: 'query', name: 'followers', plugin: '_system', describe: '/好友 — （管理員）好友/封鎖統計', scope: 'all' });

  // /規則 — 審核 Luna 自己從對話學到的新規則（管理員）；Luna 學到新規則時會先 LINE 通知
  const lunaBase = (config.providers.llm?.type === 'luna' && (config.providers.llm.baseUrl || config.providers.llm.base_url) || '').replace(/\/$/, '');
  router.add(/^\/規則(?:\s+(採用|不採用)\s*#?(\d+))?$/i, async (match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    if (!lunaBase) return '未接 Luna，沒有規則可審';
    try {
      if (match[1]) {
        const ok = match[1] === '採用';
        const res = await fetch(`${lunaBase}/api/ext/evolution/${match[2]}/review`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ok }),
        });
        const body = await res.json().catch(() => ({}));
        if (res.status === 404) return `找不到待審的 #${match[2]}（可能已審過）`;
        if (!body.success) return `⚠️ 審核失敗：${body.error || res.status}`;
        return ok ? `✅ 已採用 #${body.rule.id}：${body.rule.rule}` : `🗑️ 不採用 #${body.rule.id}`;
      }
      const res = await fetch(`${lunaBase}/api/ext/evolution/pending`);
      const body = await res.json().catch(() => ({}));
      if (!body.success) return `⚠️ 讀不到待審規則：${body.error || res.status}`;
      if (!body.rules.length) return '目前沒有待審的規則';
      const lines = [`🧠 待審規則（${body.rules.length}）`];
      for (const r of body.rules) lines.push('────────────', `#${r.id} ${r.rule}`, `理由：${r.reason}`);
      lines.push('', '採用：/規則 採用 編號　不採用：/規則 不採用 編號');
      return lines.join('\n');
    } catch (err) {
      return `⚠️ 連不到 Luna：${err.message}`;
    }
  }, { type: 'query', name: 'review-rules', plugin: '_system', describe: '/規則 [採用|不採用 編號] — （管理員）審核 Luna 自己學到的規則', scope: 'all' });

  // /群組 — bot 目前在哪些群組（管理員）
  router.add(/^\/群組$/i, async (_match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    if (!followersDb) return '未啟用群組追蹤';
    const rows = followersDb.all(`SELECT group_id, group_name FROM bot_groups WHERE status='active' ORDER BY joined_at DESC`);
    if (!rows.length) return '目前沒有記錄到 bot 所在的群組\n（追蹤從啟用後加入的群組才有）';
    const lines = [`👥 Bot 所在群組（${rows.length}）`];
    for (const g of rows) {
      const opened = (groupPerms[g.group_id] || []);
      lines.push('────────────');
      lines.push(`${g.group_name || '(未命名)'}`);
      lines.push(`${g.group_id}`);
      lines.push(opened.length ? `已開通：${opened.join('、')}` : '⚠️ 未開通任何功能');
    }
    return lines.join('\n');
  }, { type: 'query', name: 'bot-groups', plugin: '_system', describe: '/群組 — （管理員）查看 bot 所在群組', scope: 'all' });

  // /離開群組 <groupId> — 讓 bot 退出某群組（管理員）
  router.add(/^\/離開群組\s+(.+)$/i, async (match, ctx) => {
    if (!isAdmin(ctx.userId)) return '⛔ 僅管理員可用';
    const gid = match[1].trim();
    if (!/^[CR][0-9a-f]{32}$/i.test(gid)) return '請給正確的群組 ID（C 或 R 開頭共 33 碼）';
    try {
      await lineApi.leaveChat(gid);
      if (followersDb) followersDb.run(`UPDATE bot_groups SET status='left', left_at=datetime('now','+8 hours') WHERE group_id=?`, gid);
      return `✅ 已讓 bot 離開群組\n${gid}`;
    } catch (err) {
      return `⚠️ 離開失敗：${err.message}`;
    }
  }, { type: 'query', name: 'leave-group', plugin: '_system', describe: '/離開群組 <groupId> — （管理員）讓 bot 退出群組', scope: 'all' });

  // LLM fallback：私訊 + 有 _llm 權限的群組，未匹配指令時用 LLM 回覆
  const llm = registry.get('llm');

  const webhookHandler = createWebhookHandler({
    dedup: createEventDedup(dataDir),
    channelSecret: config.line.channelSecret,
    router,
    lineApi,
    logger,
    allowlist: allowSet,
    onFollow: async ({ userId }) => { await recordFollow(userId); },
    onUnfollow: async ({ userId }) => { recordUnfollow(userId); },
    onJoin: async ({ groupId }) => { await onBotJoin(groupId); },
    onLeave: async ({ groupId }) => { await onBotLeave(groupId); },
    onChatSeen: async ({ chatId }) => { await onChatSeen(chatId); },
    onPostback: async (ctx) => {
      for (const h of pluginHooks.postback) {
        try { if (await h.fn(ctx)) return; } catch (err) { console.error(`[hook:${h.plugin}] postback error: ${err.message}`); }
      }
    },
    onGroupText: (ctx) => {
      for (const h of pluginHooks.groupText) {
        try { h.fn(ctx); } catch (err) { console.error(`[hook:${h.plugin}] groupText error: ${err.message}`); }
      }
      // 貼圖、照片、位置：沒有人會回，回覆可以拿來貼排著的東西
      if (idleEvent(ctx.event)) runIdleHooks(pluginHooks.idleReply, { chatId: ctx.chatId, replyToken: ctx.event.replyToken }).catch(() => {});
    },
    onUnmatched: async ({ userId, groupId, roomId, sourceType, text, replyToken, event }) => {
      const isGroup = sourceType === 'group' || sourceType === 'room';
      const trimmed = (text || '').trim();

      // 以 / 開頭但沒命中任何指令 → 打錯/不存在的指令，不丟給 LLM（避免假回覆）
      // （合法但該群沒開權限的指令會在 router 被 groupBlocked 攔下，不會走到這裡）
      if (trimmed.startsWith('/')) {
        const allowed = isGroup ? (groupPerms[groupId] || groupPerms['*'] || []) : null;
        // 私訊一律提示；群組只在有 _llm 的對話型群組提示（避免跨 bot 刷屏）
        if (!isGroup || allowed.includes('_llm')) {
          const cmd = trimmed.split(/\s+/)[0];
          try {
            await lineApi.reply(replyToken, `❓ 找不到指令「${cmd}」\n輸入 /help 查看可用指令`);
          } catch { /* replyToken 過期就算了 */ }
        }
        return;
      }

      // 群組：plugin 先接手（如小帥）；接手的群組不再交給 LLM fallback
      if (isGroup) {
        for (const h of pluginHooks.unmatched) {
          try {
            if (await h.fn({ userId, chatId: groupId || roomId, sourceType, text, replyToken, event })) return { plugin: h.plugin };
          } catch (err) { console.error(`[hook:${h.plugin}] unmatched error: ${err.message}`); }
        }
      }

      // 私訊：plugin 先看要不要接手（如健身教練只接健身相關的話），沒接才交給 LLM
      if (!isGroup) {
        for (const h of pluginHooks.privateText) {
          try {
            if (await h.fn({ userId, text, replyToken, event })) return { plugin: h.plugin };
          } catch (err) { console.error(`[hook:${h.plugin}] privateText error: ${err.message}`); }
        }
      }

      // 群組：沒有指令、沒有 plugin 接手、那群也沒開 _llm → 這則的回覆沒人要用，給 plugin 貼排著的東西
      if (isGroup && idleAllowed({ isGroup, text, groupPerms: groupPerms[groupId || roomId] || groupPerms['*'] || [] })) {
        await runIdleHooks(pluginHooks.idleReply, { chatId: groupId || roomId, replyToken });
        return { plugin: '_idle' };
      }

      if (!llm) {
        console.log(`[fallback] unmatched: ${text.slice(0, 60)}`);
        return;
      }

      // 群組：只有 groups.json 中有 _llm 的群組才觸發 LLM
      if (isGroup) {
        const allowed = groupPerms[groupId] || groupPerms['*'] || [];
        if (!allowed.includes('_llm')) return;
      }

      try {
        const reply = await llm.chat(text, { sessionId: `line-${isGroup ? groupId : userId}` });
        if (reply) {
          try {
            await lineApi.reply(replyToken, reply);
          } catch (err) {
            // 回覆失敗：群組不改推播（依人數扣額度），私訊才補推 1 則
            if (isGroup) console.warn(`[llm-fallback] 群組回覆失敗，不改推播：${err.message}`);
            else await lineApi.push(userId, reply, { source: 'core:llm-fallback-retry' });
          }
        }
      } catch (err) {
        console.error(`[llm-fallback] error: ${err.message}`);
        try {
          await lineApi.reply(replyToken, '抱歉，目前無法處理你的訊息，請稍後再試。');
        } catch { /* replyToken 過期就算了 */ }
      }
    },
  });
  app.post(config.server.webhookPath, webhookHandler);

  // 排程 HTTP trigger
  if (config.scheduler.httpTrigger) {
    app.post(`${config.scheduler.httpPath}/:jobName`, scheduler.httpHandler);
  }

  // Log API
  logger.registerRoutes(app);

  // 管理 API
  app.get('/api/routes', (_req, res) => res.json(router.list()));
  app.get('/api/schedules', (_req, res) => res.json(scheduler.list()));
  app.get('/api/group-permissions', (_req, res) => res.json(router.getGroupPermissions()));
  // bot 目前所在群組（給 /api/push 用名稱找 groupId，如公告 skill）
  app.get('/api/groups', (_req, res) => {
    if (!followersDb) return res.json([]);
    const rows = followersDb.all(`SELECT group_id, group_name, joined_at FROM bot_groups WHERE status='active' ORDER BY joined_at DESC`);
    res.json(rows.map(g => ({ id: g.group_id, name: g.group_name || '', plugins: groupPerms[g.group_id] || [] })));
  });
  app.post('/api/schedules/:name/toggle', (req, res) => {
    try {
      const { name } = req.params;
      const scheds = scheduler.list();
      const current = scheds.find(s => s.name === name);
      if (!current) return res.status(404).json({ error: 'not found' });
      const enabled = scheduler.setEnabled(name, !current.enabled);
      res.json({ ok: true, name, enabled });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── 對外推播 API：其它系統 POST 一段內容 → 推到指定 LINE 對象 ──
  // 受 apiAuth 保護（區網免 key、外網需 X-API-Key）。
  //   body: { to, text }                     純文字
  //   body: { to, message: <LINE 訊息物件> } 可帶 Flex
  //   to 支援別名：me = 管理員本人；也可直接給 userId(U…)/groupId(C…)
  // 由 apiAuth 把關：本機/區網直連免金鑰；外網（經 Cloudflare）需 X-API-Key（API_KEY）。
  const PUSH_ALIASES = { me: adminUserIds[0] || '' };
  app.post('/api/push', async (req, res) => {
    try {
      const body = req.body || {};
      const to = PUSH_ALIASES[body.to] || body.to;
      if (!to) return res.status(400).json({ error: 'missing "to"（userId / groupId 或 "me"）' });

      const payload = body.message ?? body.flex ?? body.text;
      if (payload == null || payload === '') {
        return res.status(400).json({ error: 'missing "text" 或 "message"' });
      }

      // source：呼叫端自報（例 luna:health-alert），沒給記 api:unknown；allowGroup：明確要推群組（例 announce --push）
      await lineApi.push(to, payload, {
        source: `api:${String(body.source || 'unknown').slice(0, 40)}`,
        allowGroup: body.allowGroup === true,
        priority: body.priority === 'critical' ? 'critical' : undefined,
      });
      res.json({ ok: true, to, sentAt: new Date().toISOString() });
    } catch (err) {
      console.error(`[api/push] ${err.message}`);
      res.status(502).json({ error: err.message });
    }
  });

  // server.log 輪替（2026-12-02）：每天 04:00 超過 5MB 就留成 .1～.3（權限 600），原檔清空
  scheduler.add('log-rotate', '0 4 * * *', async () => {
    const r = rotateLog(resolve(ROOT, 'server.log'), { maxBytes: (Number(process.env.LOG_ROTATE_MB) || 5) * 1024 * 1024 });
    console.log(`[log-rotate] server.log ${Math.round(r.size / 1024)}KB → ${r.rotated ? '已輪替' : '不用輪替'}`);
  }, { plugin: 'core', describe: 'server.log 超過 5MB 就輪替（留 3 份）' });

  // 推播記帳查詢（2026-12-02）：GET /api/push-log?days=7 → 依來源彙總扣了幾則、被擋幾次
  app.get('/api/push-log', (req, res) => {
    const days = Math.min(62, Math.max(1, Number(req.query.days) || 7));
    res.json({ days, sources: lineApi.pushSummary?.(days) || [] });
  });

  // ── LINE 推播額度警示（2026-10-29）：每天 12:00 查本月用量，達 80% 私訊管理員，每月最多一次 ──
  // 手動觸發：POST /api/cron/line-quota-check
  const quotaDb = registry.get('db')?.getDatabase('_system');
  if (quotaDb && adminUserIds[0]) {
    const quotaAlert = createQuotaAlert({
      getQuota: () => lineApi.getQuota(),
      push: (text) => lineApi.push(adminUserIds[0], text, { source: 'core:quota-alert', priority: 'critical' }),
      topSources: () => lineApi.pushSummary?.(31) || [],
      db: quotaDb,
    });
    scheduler.add('line-quota-check', '0 12 * * *', async () => {
      const r = await quotaAlert.check();
      console.log(`[quota] ${r.month} 已用 ${r.used}／${r.limit ?? '無上限'}（${Math.round(r.ratio * 100)}%）→ ${r.reason}`);
    }, { plugin: 'core', describe: 'LINE 推播額度達 80% 時通知管理員（每月最多一次）' });
  }

  // ── 公告 API（2026-10-28）：排進群組「下一個人講話時」的免費回覆，不推播、不扣訊息額度 ──
  // 受 apiAuth 保護（同 /api/push）。body: { to: groupId, text, keepHours?, images? }（預設等 72 小時，最多 168；images 由 plugin 檢查）
  // 由開著的 plugin（小帥）接；沒有 plugin 接得了（這群沒開小帥）回 409，要發只能改用 /api/push
  app.post('/api/announce', async (req, res) => {
    const body = req.body || {};
    const to = String(body.to || '');
    const text = String(body.text || '').trim();
    if (!/^[CR][0-9a-f]{32}$/i.test(to)) return res.status(400).json({ error: 'to 要是群組 ID（C 或 R 開頭）' });
    if (!text) return res.status(400).json({ error: 'missing "text"' });
    if (text.length > 5000) return res.status(400).json({ error: '超過 LINE 單則 5000 字' });
    const keepMs = Math.min(168, Math.max(1, Number(body.keepHours) || 72)) * 3600_000;
    const errors = [];
    for (const h of pluginHooks.announce) {
      try {
        const r = await h.fn({ chatId: to, text, keepMs, images: body.images });
        if (r?.ok) return res.json({ ok: true, to, mode: 'reply', plugin: h.plugin, keepHours: keepMs / 3600_000, queuedAt: new Date().toISOString() });
        if (r?.error) errors.push(r.error);
      } catch (err) { errors.push(err.message); }
    }
    res.status(409).json({ error: errors[0] || '沒有可以用免費回覆的 plugin' });
  });

  // LINE Profile 查詢（Dashboard 用）
  const profileCache = new Map(); // id → { data, ts }
  const PROFILE_TTL = 10 * 60_000; // 10 分鐘快取

  app.get('/api/line/profile/:id', async (req, res) => {
    const { id } = req.params;
    if (!id || id.startsWith('(')) return res.json({ error: 'invalid id' });

    // 快取
    const cached = profileCache.get(id);
    if (cached && Date.now() - cached.ts < PROFILE_TTL) {
      return res.json(cached.data);
    }

    try {
      let data;
      if (id.startsWith('C') || id.startsWith('R')) {
        // groupId / roomId
        data = await lineApi.getGroupSummary(id);
        if (data) data._type = 'group';
      } else {
        // userId
        data = await lineApi.getProfile(id);
        if (data) data._type = 'user';
      }
      if (data) {
        profileCache.set(id, { data, ts: Date.now() });
        return res.json(data);
      }
      res.json({ error: 'not found' });
    } catch (err) {
      res.json({ error: err.message });
    }
  });
  app.get('/api/health', (_req, res) => res.json({
    status: 'ok',
    plugins: loaded,
    routes: router.list().length,
    schedules: scheduler.list().length,
    providers: registry.list(),
    uptime: process.uptime(),
  }));

  // Graceful shutdown
  const shutdown = async () => {
    console.log('[linebot-framework] shutting down...');
    logger.close();
    await registry.closeAll();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // 錯誤處理：壞掉的 JSON、太大的 body、其他沒接住的錯，一律回固定的 JSON，不回預設錯誤頁（會帶 stack trace 和主機路徑）
  app.use((err, req, res, _next) => {
    const status = err?.type === 'entity.too.large' ? 413 : (err?.type === 'entity.parse.failed' || err?.status === 400) ? 400 : 500;
    if (status === 500) console.error(`[linebot-framework] ${req.method} ${req.path} 出錯：${err?.message || err}`);
    if (res.headersSent) return;
    res.status(status).json({ ok: false, error: status === 413 ? '送來的資料太大' : status === 400 ? '格式不對' : '出了點問題' });
  });

  // 啟動
  app.listen(config.server.port, () => {
    console.log(`[linebot-framework] running on :${config.server.port}`);
    console.log(`[linebot-framework] webhook: ${config.server.webhookPath}`);
    console.log(`[linebot-framework] plugins: ${loaded.join(', ') || '(none)'}`);
    console.log(`[linebot-framework] providers: ${registry.list().join(', ') || '(none)'}`);
    console.log(`[linebot-framework] routes: ${router.list().length}, schedules: ${scheduler.list().length}`);
  });
}

main().catch(err => {
  console.error('[linebot-framework] fatal:', err);
  process.exit(1);
});
