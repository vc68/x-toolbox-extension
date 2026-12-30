/* ============================================================
   X 工具箱 · 后台服务
   职责：
   1) 新标签页打开原图后，把焦点「无条件、稳定地」切回原来的 X 标签页
   2) 响应快捷键：执行流程 / 开关自动回跳

   回跳触发通道（任何一条命中都会切回）：
   ① onActivated：原图标签页被激活
   ② onUpdated ：原图标签页的 URL 变成 twimg
   ③ onCreated ：带 openerTabId 的新标签页刚创建
   ④ watcher   ：arm 之后后台持续巡检所有标签页（最稳的兜底）
   ⑤ imgLoaded ：原图页自己上报

   核心保证：只要 arm 有效（默认 30 秒），后台每 150ms 主动扫一遍，
   发现「arm 之后新出现的原图标签页」就立刻切回——不等事件、不等它激活、
   不依赖原图页注入脚本。图片在前台打开还是后台打开，结果都一样。
   ============================================================ */
'use strict';

/* ---------- 默认设置 ---------- */
const DEFAULTS = {
  autoReturn: true,      // 打开原图后自动回到本页
  armOnManual: true,     // 手动点 Original 也生效
  returnDelay: 1000,     // 发现原图页后等这么久再切回（ms，默认 1 秒）
  returnMode: 'timed',   // 'timed' 等 returnDelay 再切回 | 'immediate' 不等，立刻切回
  pageHotkey: 'auto',    // 页面内快捷键：'auto' | 'off' | 'Alt+Shift+X' 之类
};

const PAGE_HOTKEY_FALLBACK = 'Alt+Shift+X';

/* ---------- 时间参数 ---------- */
const ARM_TTL = 30000;            // arm（一次「刚点了 Original」）有效期
const WATCH_STEP = 150;           // 巡检间隔
const URL_WAIT_TIMEOUT = 2500;    // 等新标签页 URL 落地
const URL_WAIT_STEP = 60;
const QUICK_WINDOW = 3000;        // arm 后这么短时间里出现的「非图片页」也认
const BATCH_GATHER = 350;         // 发现第一张原图后，再多等这么久把其余几张一起收了
const SETTLE_MS = 3000;           // 切回后确认没有新原图页的静默期，之后收尾（多图会连着开好几张）
const VERIFY_WAIT = 120;          // 切回后验证前的等待
const RETURN_ATTEMPTS = 6;        // 切回验证重试次数
const RETRY_STEP = 180;           // 每次重试的递增等待
const GRACE_TTL = 8000;           // 切回成功后，防止被原图页抢回焦点的时间窗
const GRACE_MAX = 8;              // 宽限期内最多再抢回几次（多图时浏览器会连着激活好几个原图页）
const BADGE_MS = 1600;            // 快捷键反馈徽标的显示时长

/* ---------- 小工具 ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}
function isX(url) {
  const h = hostOf(url);
  return h === 'x.com' || h === 'twitter.com' || h === 'www.x.com' || h === 'www.twitter.com';
}
/** 原图页：*.twimg.com（放宽一点，避免多图时 URL 变体漏判） */
function isImg(url) {
  const h = hostOf(url);
  return /(^|\.)twimg\.com$/.test(h);
}
function urlOf(tab) {
  return tab ? (tab.url || tab.pendingUrl || '') : '';
}
function normalizeDelay(v) {
  const n = Number(v);
  if (!isFinite(n)) return DEFAULTS.returnDelay;
  return Math.max(0, Math.min(3000, Math.round(n)));
}
function normalizeMode(v) {
  return v === 'timed' ? 'timed' : 'immediate';
}

async function getTab(tabId) {
  try { return await chrome.tabs.get(tabId); } catch (e) { return null; }
}
async function queryAllTabs() {
  try { return (await chrome.tabs.query({})) || []; } catch (e) { return []; }
}

/** 记录一条诊断信息，弹窗里能看到，方便排查「为什么没回跳」 */
async function diag(text) {
  console.log('[X-Toolbox]', text);
  try {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ diag: { text: text, at: Date.now() } });
    }
  } catch (e) {}
}

function getSettings() {
  return new Promise((resolve) => {
    try {
      chrome.storage.sync.get(DEFAULTS, (s) => {
        const cfg = Object.assign({}, DEFAULTS, s || {});
        cfg.returnDelay = normalizeDelay(cfg.returnDelay);
        cfg.returnMode = normalizeMode(cfg.returnMode);
        if (!cfg.pageHotkey) cfg.pageHotkey = DEFAULTS.pageHotkey;
        resolve(cfg);
      });
    } catch (e) {
      resolve(Object.assign({}, DEFAULTS));
    }
  });
}

/** 实际生效的切回延迟 */
function effectiveDelay(s) {
  return s.returnMode === 'immediate' ? 0 : normalizeDelay(s.returnDelay);
}

/* ---------- armed 状态：哪个 X 标签页「刚刚触发了一次打开原图」 ---------- */
let memArm = null; // 内存副本，避免消息还没落盘就抢跑
let armFloor = 0;  // 清除 arm 后的「不采信旧数据」时间点

/* ---------- 多图支持：一次可能打开 2/3/4 个原图页，都要处理 ---------- */
let handledImgs = new Set(); // 已经切回过的原图页，不重复处理
let returnCount = 0;         // 本次 arm 里切回了几次
let lastReturnAt = 0;        // 最后一次切回的时间

async function readArm() {
  // 刚清除过 arm：这段时间里存储里可能还留着旧数据，别把它「复活」
  if (Date.now() < armFloor) return null;
  if (memArm && Date.now() <= memArm.until) return memArm;
  let a = null;
  try {
    if (chrome.storage.session) {
      const r = await chrome.storage.session.get('arm');
      a = r && r.arm ? r.arm : null;
    }
  } catch (e) {}
  // session 不可用时退回 local（服务线程重启/退化的兜底）
  if (!a) {
    try {
      const r = await chrome.storage.local.get('arm');
      a = r && r.arm ? r.arm : null;
    } catch (e) {}
  }
  if (a && Date.now() >= armFloor) memArm = a;
  return a;
}

/**
 * 快照「基准标签页」：arm 之前就已经存在的普通标签页。
 * 关键点：**图片标签页（*.twimg.com）和 URL 还没落地的标签页一律不算基准**。
 * 否则手动点 Original / 消息稍慢时，刚建好的原图页会被当成「老页面」，
 * 之后永远不再认它 —— 这正是「有时候不回跳」的头号原因。
 */
async function snapshotKnown() {
  const tabs = await queryAllTabs();
  const known = new Set();
  for (const t of tabs) {
    const u = urlOf(t);
    if (!u) continue;        // URL 没落地：不纳入基准，宁可放宽也别漏
    if (isImg(u)) continue;  // 原图页：永远算候选，不做基准
    known.add(t.id);
  }
  return known;
}

/**
 * 记录 arm。返回 arm 对象（供调用方「先回复、后做事」）。
 * 注意：这里**必须先把基准快照做好再返回**，因为内容脚本收到回复就会点 Original。
 */
async function setArm(tabId) {
  const now = Date.now();

  // 幂等：短时间内对同一个标签页重复 arm（消息重发 / 双击）不重新快照，
  // 否则会把「刚打开的原图页」当成 arm 之前就存在的老标签页。
  if (tabId && memArm && memArm.tabId === tabId && now - memArm.at < 2000) return memArm;

  if (!tabId) {
    memArm = null;
    armFloor = Date.now() + 200;
    knownTabs = new Set();
    handledImgs = new Set();
    returnCount = 0;
    lastReturnAt = 0;
    finalSweepDone = false;
    stopWatch();
    try {
      if (chrome.storage.session) await chrome.storage.session.remove('arm');
      await chrome.storage.local.remove('arm');
    } catch (e) {}
    return null;
  }

  const known = await snapshotKnown(); // 必须在点击前完成
  knownTabs = known;
  handledImgs = new Set();
  returnCount = 0;
  lastReturnAt = 0;
  finalSweepDone = false;
  armFloor = 0;

  const arm = { tabId: tabId, at: now, until: now + ARM_TTL, known: Array.from(known) };
  memArm = arm;
  return arm;
}

/** arm 落盘 + 拉起源检（放在回复之后做，别拖慢内容脚本的点击） */
async function afterArm(arm) {
  try {
    if (chrome.storage.session) await chrome.storage.session.set({ arm: arm });
    await chrome.storage.local.set({ arm: arm });
  } catch (e) {}
  await diag('已记录：X 标签页 ' + arm.tabId + ' 点了 Original，开始等待原图页');
  startWatch();
}

function armValid(arm, tabId) {
  if (!arm || !arm.tabId) return false;
  if (Date.now() > arm.until) return false;
  if (tabId !== undefined && arm.tabId !== tabId) return false;
  return true;
}

/* ---------- 巡检兜底：不等事件，主动找「新出现」的原图标签页 ---------- */
let watchTimer = null;
let watchBusy = false;
let finalSweepDone = false;
let knownTabs = new Set(); // arm 那一刻的基准标签页（原图页不在其中）

function startWatch() {
  finalSweepDone = false;
  if (watchTimer) return;
  watchTimer = setInterval(watchTick, WATCH_STEP);
}

function stopWatch() {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
}

/** arm 之后新出现、还没处理过的标签页（排除 X 页面自己） */
async function collectNewTabs(originTabId) {
  const tabs = await queryAllTabs();
  const out = [];
  for (const t of tabs) {
    if (t.id === originTabId) continue;
    if (knownTabs.has(t.id)) continue;   // 只认 arm 之后新出现的标签页
    if (handledImgs.has(t.id)) continue; // 这一批已经处理过
    const u = urlOf(t);
    if (!u) continue;                    // URL 还没落地，等下一轮
    if (isX(u)) continue;
    out.push(t);
  }
  return out;
}

/** 从候选里挑一个：图片页优先，且优先当前激活着的那个 */
function pickTarget(tabs, armAt, opts) {
  if (!tabs.length) return null;
  const imgs = tabs.filter((t) => isImg(urlOf(t)));
  if (imgs.length) return imgs.find((t) => t.active) || imgs[0];
  // 不是图片页：只在 arm 后的很短窗口里认，避免误伤用户自己开的标签页
  if (opts && opts.onlyImages) return null;
  if (Date.now() - (armAt || 0) > QUICK_WINDOW) return null;
  return tabs.find((t) => t.active) || tabs[0];
}

/**
 * 认领这一批：多图时会一次打开 2/3/4 个原图页，整批标记为已处理，
 * 只切回一次，剩下的交给宽限期抢回，避免焦点来回横跳。
 */
function claimBatch(target, tabs) {
  const ids = [];
  const targetIsImg = isImg(urlOf(target));
  for (const t of tabs) {
    if (targetIsImg && !isImg(urlOf(t))) continue;
    if (handledImgs.has(t.id)) continue;
    handledImgs.add(t.id);
    ids.push(t.id);
  }
  if (!handledImgs.has(target.id)) {
    handledImgs.add(target.id);
    ids.push(target.id);
  }
  return ids;
}

/** 切回失败时把这一批放回去，下一轮还能再试 */
function releaseBatch(ids) {
  for (const id of ids || []) handledImgs.delete(id);
}

/**
 * 跑一轮：找候选 → 认领 → 切回。
 * 返回 true 表示这一轮确实切回了。
 */
async function processOnce(arm, originTabId, opts) {
  opts = opts || {};
  if (inFlight[originTabId]) return false; // 已有一次切回在进行，交给它

  const tabs = await collectNewTabs(originTabId);
  const target = pickTarget(tabs, arm.at, opts);
  if (!target) return false;

  const s = await getSettings();
  if (!s.autoReturn) return false;

  const ids = claimBatch(target, tabs);
  const delay = effectiveDelay(s);
  // 匀一小段时间出来，让 2/3/4 张原图都冒出来，一次性认领，只切回一次
  const gather = Math.min(BATCH_GATHER, delay);
  if (gather > 0) await sleep(gather);
  const allIds = ids.concat(claimBatch(target, await collectNewTabs(originTabId)));

  await diag('发现原图页 ' + allIds.join('/') + '（' + (hostOf(urlOf(target)) || '未知') + '），'
    + (delay > 0 ? '等 ' + delay + 'ms 后切回' : '立即切回'));
  const ok = await handleImageTab(target.id, originTabId, urlOf(target), 0, gather);
  if (!ok) releaseBatch(allIds);
  return ok;
}

/** 巡检主循环：arm 有效期内一直扫，过期前再兜底扫一次 */
async function watchTick() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    const arm = await readArm();
    if (!arm || !arm.tabId) { stopWatch(); return; }

    if (!armValid(arm)) {
      // arm 过期：做最后一次兜底扫描（只认图片页），然后收工
      if (!finalSweepDone) {
        finalSweepDone = true;
        const s = await getSettings();
        if (s.autoReturn) {
          const ok = await processOnce(arm, arm.tabId, { onlyImages: true });
          if (ok) await diag('收尾兜底：又切回了一次');
        }
      }
      stopWatch();
      return;
    }

    const s = await getSettings();
    if (!s.autoReturn) { stopWatch(); return; }

    const did = await processOnce(arm, arm.tabId);
    if (!did && returnCount > 0 && Date.now() - lastReturnAt > SETTLE_MS) {
      await diag('回跳完成：本次共切回 ' + returnCount + ' 次');
      await setArm(null);
    }
  } catch (e) {
  } finally {
    watchBusy = false;
  }
}

/* ---------- 切回执行 ---------- */
const inFlight = Object.create(null); // originTabId -> true，防并发重复切
let grace = null;                     // { imgTabIds, originTabId, until, count }

/**
 * 把焦点切回 X 标签页。
 * - 原标签页被关掉时，退回到最近用过的 X 标签页（「无论如何都要回到 X」）
 * - 窗口被最小化时先恢复，再聚焦
 */
async function activateOrigin(originTabId) {
  let tab = await getTab(originTabId);
  if (!tab) {
    tab = await pickXTab();      // 原标签页没了，随便找个 X 标签页回去
    if (!tab) return null;
  }
  try {
    await chrome.tabs.update(tab.id, { active: true });
  } catch (e) {
    return null;
  }
  try {
    const win = await chrome.windows.get(tab.windowId);
    const minimized = !!(win && win.state === 'minimized');
    if (minimized) {
      try { await chrome.windows.update(tab.windowId, { state: 'normal' }); } catch (e) {}
    }
    const last = await chrome.windows.getLastFocused();
    if (minimized || !last || last.id !== tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch (e) {}
  return tab;
}

/** 等新标签页的 URL 落地（刚创建时常常是空的 / about:blank） */
async function waitForUrl(tabId, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const t = await getTab(tabId);
    if (!t) return null;
    const u = urlOf(t);
    if (u && !/^(about|chrome|edge|devtools):/i.test(u)) return t;
    if (Date.now() >= deadline) return null;
    await sleep(URL_WAIT_STEP);
  }
}

async function notifyContent(tabId, msg, tries) {
  const n = tries || 1;
  for (let i = 0; i < n; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, msg);
      return true;
    } catch (e) {
      /* 内容脚本没注入（页面加载早于安装/更新）或标签页已关闭 */
      if (i < n - 1) await sleep(150);
    }
  }
  return false;
}

async function markReturned(originTabId, imgTabId, imgUrl, graceCount) {
  // 多图时整批原图页都纳入宽限期：任何一个被浏览器晚一步激活，都能再抢回来
  const batch = Array.from(handledImgs);
  grace = {
    imgTabId: imgTabId,
    imgTabIds: batch.length ? batch : [imgTabId],
    originTabId: originTabId,
    until: Date.now() + GRACE_TTL,
    count: graceCount || 0,
  };
  returnCount++;
  lastReturnAt = Date.now();
  const ok = await notifyContent(originTabId, { type: 'returned', url: imgUrl || '' }, 3);
  await diag('已切回 ' + originTabId + '（第 ' + returnCount + ' 次，原图页 ' + imgTabId + '）'
    + (ok ? '' : '，但页面通知未送达'));
}

/** 真正的切换动作：延迟 → 激活 → 验证 → 重试 */
async function switchBack(originTabId, imgTabId, imgUrl, graceCount, gatherMs) {
  const s = await getSettings();
  if (!s.autoReturn) return false;

  // gatherMs 是前面用来「等多图都冒出来」的时间，从总等待里扣掉，保证总时长就是 returnDelay
  const delay = Math.max(0, effectiveDelay(s) - (gatherMs || 0));
  if (delay > 0) await sleep(delay);

  let originId = originTabId;
  for (let i = 0; i < RETURN_ATTEMPTS; i++) {
    const tab = await activateOrigin(originId);
    if (!tab) {
      await diag('找不到要切回的 X 标签页，放弃：' + originId);
      return false;
    }
    originId = tab.id;
    await sleep(VERIFY_WAIT);

    const t = await getTab(originId);
    if (t && t.active) {
      await markReturned(originId, imgTabId, imgUrl, graceCount);
      return true;
    }
    // 又被打回去了：等一下再试，等待时间逐次变长
    await sleep(RETRY_STEP * (i + 1));
  }

  await diag('多次尝试后仍未切回标签页 ' + originId);
  return false;
}

/**
 * 统一入口：发现原图页 → 等 returnDelay（默认 1 秒）→ 切回。
 * 不再要求原图页先抢到焦点：多图时最后打开的那张才是 active，
 * 死等激活只会让整条链超时。
 */
async function handleImageTab(imgTabId, originTabId, imgUrl, graceCount, gatherMs) {
  if (inFlight[originTabId]) return false;
  inFlight[originTabId] = true;
  try {
    const s = await getSettings();
    if (!s.autoReturn) return false;

    let url = imgUrl || '';
    if (!url) {
      const t = await getTab(imgTabId);
      url = urlOf(t);
    }
    return await switchBack(originTabId, imgTabId, url, graceCount, gatherMs);
  } finally {
    delete inFlight[originTabId];
  }
}

/** 新出现的原图页 + arm 有效 → 切回（三条被动通道共用） */
async function tryReturnFrom(tabId, url) {
  const s = await getSettings();
  if (!s.autoReturn) return false;

  const arm = await readArm();
  if (!armValid(arm, undefined) || arm.tabId === tabId) return false;
  if (knownTabs.has(tabId)) return false;   // arm 之前就存在的老标签页，不是这次打开的
  if (handledImgs.has(tabId)) return false; // 这一批已经切回过了
  // 不是图片页时，只在 arm 后的短窗口里认，避免误伤用户自己开的标签页
  if (!isImg(url) && Date.now() - (arm.at || 0) > QUICK_WINDOW) return false;
  if (inFlight[arm.tabId]) return false;    // 已有一次切回在进行，交给它

  const tabs = await collectNewTabs(arm.tabId);
  if (!tabs.some((t) => t.id === tabId)) {
    const t = await getTab(tabId);
    if (t && urlOf(t) && !isX(urlOf(t))) tabs.push(t);
  }
  const target = pickTarget(tabs, arm.at);
  if (!target) return false;
  const ids = claimBatch(target, tabs);

  await diag('通道命中：原图页 ' + target.id + '（' + (hostOf(urlOf(target)) || '未知') + '，来源 ' + arm.tabId + '）');
  const ok = await handleImageTab(target.id, arm.tabId, urlOf(target));
  if (!ok) releaseBatch(ids); // 没切回去就放回队列，别把它永久标记为「已处理」
  return ok;
}

/** 宽限期抢回：切回后浏览器又激活了这批里的原图页 → 再抢回来 */
async function graceReclaim(tabId, url, tries) {
  const n = tries || 0;
  if (n > 12) return false;
  if (!grace || Date.now() > grace.until || grace.count >= GRACE_MAX) return false;
  const ids = grace.imgTabIds || [grace.imgTabId];
  if (ids.indexOf(tabId) < 0) return false;
  if (inFlight[grace.originTabId]) {
    // 正在切回中：稍后重试，别把这次抢回丢掉
    await sleep(200);
    return graceReclaim(tabId, url, n + 1);
  }
  // 宽限期抢回不再等：把等待时间顶掉（99999）
  return switchBack(grace.originTabId, tabId, url, grace.count + 1, 99999);
}

/* ---------- 通道 1：原图标签页被激活（等 URL 落地再判断） ---------- */
chrome.tabs.onActivated.addListener(({ tabId }) => {
  (async () => {
    const t = await waitForUrl(tabId, URL_WAIT_TIMEOUT);
    if (!t) return;
    if (await tryReturnFrom(tabId, urlOf(t))) return;
    await graceReclaim(tabId, urlOf(t), 0);
  })();
});

/* ---------- 通道 2：原图标签页 URL 落地 ---------- */
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo || !changeInfo.url) return;
  if (isX(changeInfo.url)) return;
  (async () => {
    await tryReturnFrom(tabId, changeInfo.url);
  })();
});

/* ---------- 通道 3：原图标签页刚创建（提前发现） ---------- */
chrome.tabs.onCreated.addListener((tab) => {
  if (!tab.openerTabId) return;

  (async () => {
    const op = await getTab(tab.openerTabId);
    if (!op || !isX(urlOf(op))) return;

    const arm = await readArm();
    if (!armValid(arm, tab.openerTabId)) return;

    const t = await waitForUrl(tab.id, URL_WAIT_TIMEOUT);
    if (!t) return;

    await tryReturnFrom(tab.id, urlOf(t));
  })();
});

/* ---------- 通道 4：图片页自己上报（兜底） ---------- */
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'arm') {
    // 先快照基准，再回复；回复后内容脚本才会点 Original
    const id = sender.tab && sender.tab.id;
    if (id == null) { reply && reply({ ok: false }); return false; }
    (async () => {
      let arm = null;
      try { arm = await setArm(id); } catch (e) {}
      reply && reply({ ok: !!arm });   // 尽快回复，避免内容脚本等超时后「裸点」
      if (arm) afterArm(arm);          // 落盘 + 拉巡检 + 诊断，不阻塞回复
    })();
    return true; // 异步回复
  }

  if (msg.type === 'imgLoaded') {
    (async () => {
      const t = sender.tab ? await getTab(sender.tab.id) : null;
      if (!t || !isImg(urlOf(t))) { reply && reply({ ok: false }); return; }
      const ok = await tryReturnFrom(t.id, urlOf(t));
      reply && reply({ ok: ok });
    })();
    return true; // 异步回复
  }

  if (msg.type === 'getSettings') {
    getSettings().then((s) => reply && reply(s));
    return true;
  }

  // 页面问：我现在是活动标签页吗（用来判定到底切回来没有）
  if (msg.type === 'didReturn') {
    (async () => {
      let isActive = false;
      try {
        const tabs = await queryAllTabs();
        const me = tabs.find((t) => t.id === sender.tab.id);
        isActive = !!(me && me.active);
      } catch (e) {}
      reply && reply({ active: isActive });
    })();
    return true;
  }

  if (msg.type === 'diag') {
    (async () => {
      let d = null;
      try {
        if (chrome.storage.session) {
          const r = await chrome.storage.session.get('diag');
          d = r && r.diag ? r.diag : null;
        }
      } catch (e) {}
      reply && reply({ diag: d });
    })();
    return true;
  }

  // 面板/弹窗询问快捷键现状：浏览器级快捷键是否注册成功、页面内快捷键该不该启用
  if (msg.type === 'hotkeyInfo') {
    (async () => {
      const s = await getSettings();
      let browserShortcut = '';
      try {
        const cmds = await chrome.commands.getAll();
        const c = (cmds || []).find((x) => x.name === 'run-flow');
        browserShortcut = (c && c.shortcut) || '';
      } catch (e) {}
      reply && reply({
        browserShortcut: browserShortcut,
        pageHotkey: s.pageHotkey,
        defaultHotkey: PAGE_HOTKEY_FALLBACK,
        autoReturn: s.autoReturn,
        returnDelay: s.returnDelay,
        returnMode: s.returnMode,
      });
    })();
    return true;
  }
});

/* ---------- 快捷键 ---------- */
async function flashBadge(text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: color });
    await chrome.action.setBadgeText({ text: text });
    setTimeout(() => { chrome.action.setBadgeText({ text: '' }).catch(() => {}); }, BADGE_MS);
  } catch (e) {}
}

/** 优先当前标签页；否则最近用过的 X 标签页 */
async function pickXTab() {
  const tabs = await queryAllTabs();
  const xs = tabs.filter((t) => isX(urlOf(t)));
  if (!xs.length) return null;
  const active = xs.find((t) => t.active);
  if (active) return active;
  xs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return xs[0];
}

async function focusTab(tab) {
  try { await chrome.tabs.update(tab.id, { active: true }); } catch (e) {}
  try {
    const last = await chrome.windows.getLastFocused();
    if (!last || last.id !== tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  } catch (e) {}
}

async function runFlowFromShortcut() {
  const tab = await pickXTab();
  if (!tab) { await flashBadge('×', '#f4212e'); return; }

  await focusTab(tab);
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'run' });
    await flashBadge('▶', '#1d9bf0');
  } catch (e) {
    // 内容脚本没注入（安装/更新后没刷新过页面）
    await flashBadge('!', '#f4212e');
    await diag('快捷键触发失败：X 页面没刷新，内容脚本未注入（刷新页面后重试）');
  }
}

async function toggleAutoReturn() {
  const s = await getSettings();
  const next = !s.autoReturn;
  try { await chrome.storage.sync.set({ autoReturn: next }); } catch (e) {}
  await flashBadge(next ? '开' : '关', next ? '#00ba7c' : '#536471');
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'run-flow') runFlowFromShortcut();
  else if (command === 'toggle-auto-return') toggleAutoReturn();
});

/* ---------- 初始化 ---------- */
chrome.runtime.onInstalled.addListener(() => {
  try {
    chrome.storage.sync.get(DEFAULTS, (s) => {
      const cfg = Object.assign({}, DEFAULTS, s || {});
      cfg.returnDelay = normalizeDelay(cfg.returnDelay);
      cfg.returnMode = normalizeMode(cfg.returnMode);
      // 默认「等 1 秒再回跳」：把之前装过的「立刻回跳」也一起迁过来
      if (cfg.returnMode !== 'timed') {
        cfg.returnMode = 'timed';
        cfg.returnDelay = 1000;
      }
      chrome.storage.sync.set(cfg);
    });
  } catch (e) {}
});

// 服务线程被唤醒时清掉可能残留的徽标
try { chrome.action.setBadgeText({ text: '' }).catch(() => {}); } catch (e) {}

// 服务线程被唤醒时：如果还有没处理完的 arm，把巡检重新拉起来
// （MV3 会回收 service worker，定时器就没了；被动事件只能唤醒，不会自动重启巡检）
(async () => {
  try {
    const arm = await readArm();
    if (!armValid(arm, undefined)) return;
    // 恢复 arm 那一刻的基准快照。没有快照时宁可放宽（空集合），
    // 也绝不用「当前所有标签页」当基准 —— 那会把已经打开的原图页吞掉。
    knownTabs = Array.isArray(arm.known) ? new Set(arm.known) : new Set();
    startWatch();
  } catch (e) {}
})();
