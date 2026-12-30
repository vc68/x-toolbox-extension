/* ============================================================
   X 工具箱 · X(Twitter) 页面内容脚本
   悬浮窗/快捷键一键流程：点赞 → 打开 Original → 自动切回本标签页
   ============================================================ */
(function () {
  'use strict';
  if (window.__xtbLoaded) return;
  window.__xtbLoaded = true;

  const log = (...a) => console.log('[X-Toolbox]', ...a);

  const DEFAULTS = {
    autoReturn: true,
    armOnManual: true,
    returnDelay: 1000,
    returnMode: 'timed', // 'timed' 等 returnDelay（默认 1 秒）再切回 | 'immediate' 不等，立刻切回
    pageHotkey: 'auto',
    videoDownload: true, // 视频推文：点赞后自动点动作栏最右的「下载」
    autoScroll: true,    // 目标按钮不在视口内时，先滚动到它
  };

  /* ---------- 选择器（都经过实测确认） ---------- */
  /* 2026 年新版 X 把动作栏的 data-testid 全删了，改成
     div[data-engagement-action="like"] > button[aria-pressed="true|false"]，
     所以每个选择器都保留旧写法 + 新写法两套，哪套命中用哪套。 */
  const SEL = {
    article: 'article',
    // 新：data-engagement-action + aria-pressed；旧：data-testid
    like: [
      'div[data-engagement-action="like"] button[aria-pressed="false"]',
      'button[data-testid="like"]',
      'button[aria-label$=". Like"]',
    ].join(', '),
    unlike: [
      'div[data-engagement-action="like"] button[aria-pressed="true"]',
      'button[data-testid="unlike"]',
      'button[aria-label$=". Liked"]',
    ].join(', '),
    // 第三方脚本 tooi 注入的「原图打开」按钮（只有图片推文才有）
    original: 'input[type="button"][value="Original"]',
    originalBox: '.tooi-button-container-react-timeline',
    // Media Harvest 扩展注入的下载按钮：动作栏最右侧那个下载图标
    harvest: '[data-testid="harvester-button"]',
    harvestInner: '[data-testid="harvester-button"] [role="button"]',
    video: 'video',
    // 新：图片链接里的 img（tweetPhoto 也一起留着兼容旧版）
    photo: [
      '[data-testid="tweetPhoto"]',
      'a[href*="/photo/"] img',
      'img[src*="/media/"]',
    ].join(', '),
  };

  const DEFAULT_HOTKEY = 'Alt+Shift+X';
  const STEP_TIMEOUT = 12000;  // 每一步最多等多久（防止按钮一直卡在「执行中」）
  const RETURN_GRACE = 8000;   // 点了 Original 后，再等多久判定「没回跳」
  // 等后台确认 arm 的最长时间。给足余量：Service Worker 冷启动可能要几百毫秒，
  // 之前只有 400ms，超时后照样点 Original 但后台没记下 arm → 原图页没人管 → 不回跳。
  const ARM_REPLY_TIMEOUT = 2500;

  let settings = Object.assign({}, DEFAULTS);
  let running = false;
  let session = 0;
  let activeStop = null;
  let returned = false;
  let runTimer = null;
  let returnPollTimer = null;   // 主动轮询「本页是否已重新变成活动标签页」
  let clickedAt = 0;

  let browserShortcut = '';   // 浏览器级快捷键（chrome://extensions/shortcuts 里的那个）
  let recording = false;      // 正在录制页面内快捷键

  const $ = (id) => document.getElementById(id);

  /* ---------- 设置 ---------- */
  function normalizeDelay(v) {
    const n = Number(v);
    if (!isFinite(n)) return DEFAULTS.returnDelay;
    return Math.max(0, Math.min(3000, Math.round(n)));
  }

  function normalizeMode(v) {
    return v === 'timed' ? 'timed' : 'immediate';
  }

  function loadSettings(cb) {
    try {
      chrome.storage.sync.get(DEFAULTS, (s) => {
        settings = Object.assign({}, DEFAULTS, s || {});
        settings.returnDelay = normalizeDelay(settings.returnDelay);
        settings.returnMode = normalizeMode(settings.returnMode);
        settings.videoDownload = settings.videoDownload !== false;
        settings.autoScroll = settings.autoScroll !== false;
        if (!settings.pageHotkey) settings.pageHotkey = DEFAULTS.pageHotkey;
        syncUI();
        cb && cb();
      });
    } catch (e) { cb && cb(); }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      if (changes.autoReturn) settings.autoReturn = changes.autoReturn.newValue !== false;
      if (changes.armOnManual) settings.armOnManual = changes.armOnManual.newValue !== false;
      if (changes.returnDelay) settings.returnDelay = normalizeDelay(changes.returnDelay.newValue);
      if (changes.returnMode) settings.returnMode = normalizeMode(changes.returnMode.newValue);
      if (changes.videoDownload) settings.videoDownload = changes.videoDownload.newValue !== false;
      if (changes.autoScroll) settings.autoScroll = changes.autoScroll.newValue !== false;
      if (changes.pageHotkey) settings.pageHotkey = changes.pageHotkey.newValue || DEFAULTS.pageHotkey;
      syncUI();
    });
  } catch (e) {}

  /** 问后台：浏览器级快捷键注册成功了吗？ */
  function refreshHotkeyInfo(cb) {
    try {
      chrome.runtime.sendMessage({ type: 'hotkeyInfo' }, (res) => {
        void chrome.runtime.lastError;
        if (res) {
          browserShortcut = res.browserShortcut || '';
          syncUI();
        }
        cb && cb();
      });
    } catch (e) { cb && cb(); }
  }

  /* ---------- 快捷键解析 ---------- */
  const MOD_NAMES = ['ctrl', 'control', 'alt', 'shift', 'meta', 'cmd', 'command', 'macctrl'];

  function parseCombo(str) {
    if (!str || typeof str !== 'string') return null;
    const parts = str.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
    const keys = parts.filter((p) => MOD_NAMES.indexOf(p) < 0);
    if (keys.length !== 1 || keys[0].length !== 1) return null;
    const has = (n) => parts.indexOf(n) >= 0;
    return {
      key: keys[0],
      ctrl: has('ctrl') || has('control'),
      alt: has('alt'),
      shift: has('shift'),
      meta: has('meta') || has('cmd') || has('command'),
    };
  }

  function eventMatches(e, combo) {
    const c = parseCombo(combo);
    if (!c) return false;
    if (!!e.ctrlKey !== c.ctrl) return false;
    if (!!e.altKey !== c.alt) return false;
    if (!!e.shiftKey !== c.shift) return false;
    if (!!e.metaKey !== c.meta) return false;
    const k = (e.key || '').toLowerCase();
    if (k === c.key) return true;
    // 中文输入法 / 非英文键盘下 e.key 可能不是字母，用物理键位兜底
    return (e.code || '').toLowerCase() === 'key' + c.key;
  }

  /** 录制用：把键盘事件转成 'Alt+Shift+X' 这样的字符串 */
  function comboFromEvent(e) {
    let key = '';
    const code = e.code || '';
    if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
    else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
    else if (/^F([1-9]|1[0-2])$/.test(e.key || '')) key = (e.key || '').toUpperCase();
    if (!key) return null;
    if (!e.ctrlKey && !e.altKey && !e.metaKey) return null; // 至少要有 Ctrl/Alt/Command
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    return mods.join('+') + '+' + key;
  }

  /**
   * 页面内实际生效的快捷键：
   *  auto（默认）→ 浏览器级快捷键没注册成功时才在页面内启用，避免重复触发
   *  off        → 页面内不启用
   *  其它字符串 → 强制使用该组合
   */
  function effectivePageHotkey() {
    const mode = String(settings.pageHotkey == null ? 'auto' : settings.pageHotkey);
    if (mode === 'off') return '';
    if (mode === 'auto') return browserShortcut ? '' : DEFAULT_HOTKEY;
    return mode;
  }

  document.addEventListener('keydown', (e) => {
    if (recording) return; // 录制中不触发流程
    const combo = effectivePageHotkey();
    if (!combo) return;
    if (!eventMatches(e, combo)) return;
    e.preventDefault();
    e.stopPropagation();
    log('快捷键触发：' + combo);
    start();
  }, true);

  /* ---------- 可见性判断 ---------- */
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  }

  function setStatus(text) {
    const el = $('xtb-status');
    if (el) el.textContent = text;
  }

  /* ---------- 观察器（带超时，修掉「执行中」永久卡死的 bug） ---------- */
  const TICK_THROTTLE = 120; // X 页面 DOM 变动非常频繁，节流一下，别把页面拖卡

  function observeUntil(checkFn, onFound, opts) {
    opts = opts || {};
    if (activeStop) { activeStop(); activeStop = null; }

    let observer = null;
    let timer = null;
    let pendingTimer = null;
    let stopped = false;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (observer) { observer.disconnect(); observer = null; }
      if (timer) { clearTimeout(timer); timer = null; }
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      window.removeEventListener('scroll', scheduleTick, true);
      if (activeStop === stop) activeStop = null;
    };
    activeStop = stop;

    const tick = () => {
      if (stopped) return;
      let result = null;
      try { result = checkFn(); } catch (err) { return; }
      if (result) { stop(); onFound(result); }
    };

    const scheduleTick = () => {
      if (stopped || pendingTimer) return;
      pendingTimer = setTimeout(() => { pendingTimer = null; tick(); }, TICK_THROTTLE);
    };

    tick();
    if (stopped) return;

    observer = new MutationObserver(scheduleTick);
    observer.observe(document.documentElement, {
      childList: true, subtree: true,
      attributes: true,
      attributeFilter: ['data-testid', 'aria-pressed', 'class', 'style', 'value'],
    });
    // 滚动也重新检查（虚拟列表滚动时不一定触发 DOM 变更）
    window.addEventListener('scroll', scheduleTick, true);

    const ms = Number(opts.timeout) || 0;
    if (ms > 0) {
      timer = setTimeout(() => {
        if (stopped) return;
        stop();
        log('等待超时（' + ms + 'ms）');
        if (opts.onTimeout) opts.onTimeout();
      }, ms);
    }
  }

  /* ============================================================
     流程：定位推文 → 点赞 → 按媒体类型分流
       图片推文：点 tooi 的「Original」→ 新标签开原图 → 自动切回本页
       视频推文：点动作栏最右的「下载」（Media Harvest 注入的下载图标）
       混合媒体：先下载，再点 Original
     ============================================================ */

  /** 目标按钮不在视口内就先滚进来（返回是否发生了滚动） */
  function ensureInViewport(el) {
    if (!el || !el.isConnected) return false;
    if (isInViewport(el)) return false;
    if (!settings.autoScroll) return false;
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); }
    catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    log('目标按钮不在视口内，已滚动到它');
    return true;
  }

  /** 点击（必要时先等滚动生效） */
  function clickWhenReady(el, cb) {
    if (!el) { cb && cb(); return; }
    const scrolled = ensureInViewport(el);
    const fire = () => {
      try { el.click(); } catch (e) { log('点击失败', e); }
      cb && cb();
    };
    if (scrolled) setTimeout(fire, 350); else fire();
  }

  /**
   * 选「本次要操作的那条推文」：
   * 视口内、最靠上的那条带点赞按钮的 article。
   * 之前是按「视口里第一个点赞按钮」找，视频推文动作栏常在折叠线以下 → 直接找不到。
   */
  function pickTargetArticle() {
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const list = Array.from(document.querySelectorAll(SEL.article))
      .filter((a) => isVisible(a))
      .map((a) => ({ el: a, r: a.getBoundingClientRect() }))
      .filter((o) => o.r.bottom > 8 && o.r.top < vh - 8)
      .sort((x, y) => Math.max(0, x.r.top) - Math.max(0, y.r.top));

    for (const o of list) {
      if (o.el.querySelector(SEL.like) || o.el.querySelector(SEL.unlike)) return o.el;
    }
    return list.length ? list[0].el : null;
  }

  /** 这条推文是视频还是图片（视频优先：视频推文里也有 tweetPhoto 容器） */
  function mediaKind(art) {
    if (!art) return 'unknown';
    if (art.querySelector(SEL.video)) return 'video';
    if (art.querySelector(SEL.photo)) return 'image';
    if (art.querySelector('img[src*="/media/"]')) return 'image';
    return 'unknown';
  }

  /** 已点赞 → 返回 unlike 按钮；没点赞 → 返回 like 按钮 */
  function likeButtonOf(art) {
    if (!art) return null;
    const unlike = art.querySelector(SEL.unlike);
    if (unlike && isVisible(unlike)) return { el: unlike, liked: true };
    const like = art.querySelector(SEL.like);
    if (like && isVisible(like)) return { el: like, liked: false };
    return null;
  }

  /* ---------- 第一步：定位推文 + 点赞 ---------- */
  function step1() {
    log('第一步：定位推文与点赞按钮…');
    setStatus('第一步：定位推文');

    observeUntil(() => {
      const art = pickTargetArticle();
      if (!art) return null;
      const btn = likeButtonOf(art);
      if (!btn) return null; // 按钮还没渲染出来，继续等
      return { art: art, btn: btn, kind: mediaKind(art) };
    }, (res) => {
      log('目标推文媒体类型：' + res.kind);

      if (res.btn.liked) {
        log('已点赞，跳过');
        setStatus('已点赞，跳过');
        step2(res.art);
        return;
      }

      clickWhenReady(res.btn.el, () => {
        log('执行点赞点击');
        setStatus('已点赞');
        // 校验真的点上了（没变成 unlike 就提示，但不重复点，避免反复切换）
        verifyLiked(res.art, (ok) => {
          if (!ok) {
            log('点赞未确认（可能被限流/按钮没响应）');
            setStatus('点赞未确认，继续');
          }
          step2(res.art);
        });
      });
    }, {
      timeout: STEP_TIMEOUT,
      onTimeout: () => {
        setStatus('没找到点赞按钮');
        step2(null);
      },
    });
  }

  /** 点赞后等 unlike 出现，最多等 2.5 秒 */
  function verifyLiked(art, cb) {
    const t0 = Date.now();
    const timer = setInterval(() => {
      const ok = !!art.querySelector(SEL.unlike);
      if (ok || Date.now() - t0 > 2500) { clearInterval(timer); cb(ok); }
    }, 150);
  }

  /* ---------- 第二步：按媒体类型分流（严格互斥，绝不两条都走） ---------- */
  function step2(art) {
    // art 为空（第一步没定位到）时尽量再定位一次，最后才退回 document
    const scope = art || pickTargetArticle() || document.querySelector(SEL.article);
    const kind = mediaKind(scope);

    log('分流：媒体类型 = ' + kind);

    if (kind === 'video') {
      // 视频推文 → 只点下载。绝不碰 Original：
      // 视频推文本身没有 Original，任何「全页兜底」都会点到下面回复推文的按钮。
      if (settings.videoDownload === false) {
        finish('视频：自动下载已关闭');
        return;
      }
      stepDownload(scope);
      return;
    }

    // 图片 / 未知 → 只点 Original
    stepOriginal(scope);
  }

  /* ---------- 视频：点「下载」 ---------- */
  function findDownloadButton(art) {
    const scope = art || document;
    const inner = scope.querySelector(SEL.harvestInner);
    if (inner && isVisible(inner)) return { btn: inner, box: inner.closest(SEL.harvest) || inner };
    const box = scope.querySelector(SEL.harvest);
    if (box && isVisible(box)) return { btn: box, box: box };

    // 本推文里没有（结构变动 / 还没注入）→ 只有当全页只有一个下载按钮时才用它，
    // 避免误点别的推文的下载
    if (art) {
      const all = Array.from(document.querySelectorAll(SEL.harvest)).filter((b) => isVisible(b));
      if (all.length === 1) {
        const only = all[0];
        const inner2 = only.querySelector('[role="button"]');
        return { btn: inner2 || only, box: only };
      }
    }
    return null;
  }

  function stepDownload(art) {
    log('第二步：视频 → 等待下载按钮…');
    setStatus('视频：等待下载按钮');

    observeUntil(() => findDownloadButton(art), (found) => {
      const box = found.box;
      clickWhenReady(found.btn, () => {
        log('已点击下载按钮');
        setStatus('已点击下载，等待完成…');
        waitDownloadResult(art, box, (ok) => {
          log(ok ? '下载完成（按钮变 success）' : '下载状态未确认');
          finish(ok ? '视频已下载' : '已点击下载（未确认完成）');
        });
      });
    }, {
      timeout: STEP_TIMEOUT,
      onTimeout: () => finish('没找到下载按钮'),
    });
  }

  let dlTimer = null;

  /**
   * Media Harvest 下载中的类名是 `harvester status downloading`，完成后变 `... success`。
   * 注意 success 会一直留着（同一个视频再点也不会重复下载），所以要先记下点击前的类名，
   * 只有「类名真的变了」才算这次下载成功。
   */
  function waitDownloadResult(art, box, cb) {
    if (dlTimer) { clearInterval(dlTimer); dlTimer = null; }
    const pre = String((box && box.className) || '');
    const t0 = Date.now();
    let sawBusy = false;

    dlTimer = setInterval(() => {
      const cur = (art && art.querySelector(SEL.harvest)) || box;
      const cls = String((cur && cur.className) || '');
      if (/downloading|pending|loading/i.test(cls)) sawBusy = true;
      const changed = cls !== pre;
      if (/success/i.test(cls) && (sawBusy || changed)) {
        clearInterval(dlTimer); dlTimer = null; cb(true); return;
      }
      if (Date.now() - t0 > 5000) {
        clearInterval(dlTimer); dlTimer = null; cb(false);
      }
    }, 200);
  }

  /* ---------- 图片：Original + 自动回到本标签页 ---------- */
  /**
   * 只在「这一条推文内部」找 Original。
   * 绝不做全页兜底 —— 视频推文自己没有 Original，全页兜底会命中下面回复推文的按钮，
   * 表现就是「视频下载完了还去点原图，甚至等用户滑到图片时才打开」。
   */
  function findOriginalButton(art) {
    if (art) {
      const own = Array.from(art.querySelectorAll('input[type="button"]'))
        .filter((b) => b.value === 'Original' && isVisible(b));
      return own.length ? own[0] : null;
    }

    // art 完全拿不到（极端情况）才退回全页，且只认视口内的
    const loose = Array.from(document.querySelectorAll(SEL.original))
      .filter((b) => isVisible(b) && isInViewport(b));
    return loose.length ? loose[0] : null;
  }

  function stepOriginal(art) {
    // 双保险：视频推文绝不点 Original（不管走哪条路径进来的）
    if (mediaKind(art) === 'video') {
      log('这是视频推文，不点 Original');
      finish();
      return;
    }

    log('第三步：等待 Original 按钮…');
    setStatus('等待原图按钮…');

    observeUntil(() => {
      const btn = findOriginalButton(art);
      if (btn) return { btn: btn };
      // 媒体是懒加载的：一开始可能判成「未知」，等视频渲染出来就立刻改走下载
      if (art && mediaKind(art) === 'video') return { video: true };
      return null;
    }, (res) => {
      if (res.video) {
        log('等待中发现这是视频推文，改走下载');
        stepDownload(art);
        return;
      }
      log('检测到 Original 按钮');
      clickOriginal(res.btn);
    }, {
      timeout: STEP_TIMEOUT,
      onTimeout: () => finish('未找到 Original 按钮（超时）'),
    });
  }

  /** 先让后台记好「谁点的 Original」，再点击，避免新标签页比消息更快 */
  function armReturn(cb) {
    let done = false;
    const fire = (ok) => { if (done) return; done = true; cb && cb(ok); };
    const guard = setTimeout(() => {
      log('后台 arm 确认超时，仍继续点击（后台巡检会兜底）');
      fire(false);
    }, ARM_REPLY_TIMEOUT);
    try {
      chrome.runtime.sendMessage({ type: 'arm' }, (res) => {
        void chrome.runtime.lastError;
        clearTimeout(guard);
        fire(!!(res && res.ok));
      });
    } catch (e) {
      clearTimeout(guard);
      fire(false);
    }
  }

  function stopReturnPoll() {
    if (returnPollTimer) { clearInterval(returnPollTimer); returnPollTimer = null; }
  }

  function finish(msg) {
    if (runTimer) { clearTimeout(runTimer); runTimer = null; }
    stopReturnPoll();
    if (dlTimer) { clearInterval(dlTimer); dlTimer = null; }
    if (activeStop) { activeStop(); activeStop = null; }
    if (msg) setStatus(msg);
    running = false;
    resetRunButton();
  }

  /* ---------- 回跳判定：后台通知 + 页面重新可见（双保险） ---------- */
  let hiddenAfterClick = false;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (running) hiddenAfterClick = true;
      return;
    }
    if (!hiddenAfterClick) return;
    hiddenAfterClick = false;
    if (running && !returned) {
      // 被原图标签页抢走焦点后又回到前台 = 已经切回来了
      returned = true;
      finish('原图已打开，已回到当前标签页');
    }
  });

  function clickOriginal(btn) {
    returned = false;
    hiddenAfterClick = false;
    clickedAt = Date.now();
    stopReturnPoll();

    // 按钮在折叠线以下时先滚进来，否则点击可能落空
    const scrollWait = ensureInViewport(btn) ? 350 : 0;

    const doClick = () => {
      if (!settings.autoReturn) {
        setStatus('已点击 Original');
        try { btn.click(); } catch (e) { log('点击失败', e); }
        log('点击 Original 按钮');
        finish();
        return;
      }

      setStatus('准备打开 Original…');
      armReturn((armOk) => {
        try { btn.click(); } catch (e) { log('点击失败', e); }
        clickedAt = Date.now();
        log('点击 Original 按钮' + (armOk ? '（后台已确认 arm）' : '（arm 未确认，靠后台巡检兜底）'));
        setStatus('已点击 Original，等待回跳…');

        // 后台切回一般在 1 秒内；加上「立即/定时」的延迟再多给点兜底时间
        const delay = settings.returnMode === 'immediate' ? 0 : normalizeDelay(settings.returnDelay);
        const deadline = Date.now() + delay + RETURN_GRACE;

        // 主动轮询：不管后台有没有发通知，只要本页重新成为活动标签页就算回跳成功。
        // 判定要排除「刚点完还没被抢走焦点」的那一瞬间，所以要求
        // 要么已经出现过一次 hidden（被原图页抢走焦点），要么已过了 1.5 秒。
        returnPollTimer = setInterval(() => {
          if (returned) { stopReturnPoll(); return; }
          const settled = hiddenAfterClick || (Date.now() - clickedAt > 1500);
          try {
            chrome.runtime.sendMessage({ type: 'didReturn' }, (res) => {
              void chrome.runtime.lastError;
              if (returned) return;
              if (settled && res && res.active) {
                returned = true;
                finish('原图已打开，已回到当前标签页');
              }
            });
          } catch (e) {}
          if (Date.now() > deadline) {
            stopReturnPoll();
            if (!returned) finish('已点击 Original，但没检测到回跳（弹窗底部可看诊断）');
          }
        }, 400);
      });
    };

    if (scrollWait) setTimeout(doClick, scrollWait); else doClick();
  }

  /* ---------- 收到后台通知 ---------- */
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;
      if (msg.type === 'returned') {
        returned = true;
        finish('原图已在新标签打开，已回到当前标签页');
      } else if (msg.type === 'run') {
        start();
      }
    });
  } catch (e) {}

  /* ---------- 手动点 Original 也生效（可选） ---------- */
  document.addEventListener('click', (e) => {
    if (!settings.autoReturn || settings.armOnManual === false) return;
    const t = e.target;
    if (!t || !t.closest) return;
    const btn = t.closest('input[type="button"][value="Original"]');
    if (!btn) return;
    armReturn(null);
  }, true);

  /* ---------- 悬浮窗 UI ---------- */
  function resetRunButton() {
    const btn = $('xtb-run');
    if (!btn) return;
    btn.disabled = false;
    btn.style.opacity = '1';
    btn.textContent = '执行';
  }

  function hotkeyDisplayText() {
    if (recording) return '请按组合键…';
    const eff = effectivePageHotkey();
    if (eff) return eff + (String(settings.pageHotkey) === 'auto' ? '（自动启用）' : '');
    if (browserShortcut) return browserShortcut + ' · 浏览器级';
    return '未启用';
  }

  function hotkeyHintText() {
    const eff = effectivePageHotkey();
    if (browserShortcut && eff) return '浏览器级：' + browserShortcut + '；页面内：' + eff;
    if (browserShortcut) return '浏览器级快捷键已生效，可在 chrome://extensions/shortcuts 修改';
    if (eff) return '浏览器级快捷键没注册上，已在页面内启用 ' + eff;
    return '点击上方输入框可录制页面内快捷键';
  }

  function syncUI() {
    const cb = $('xtb-return');
    if (cb) cb.checked = settings.autoReturn !== false;

    const cbv = $('xtb-video');
    if (cbv) cbv.checked = settings.videoDownload !== false;

    const mode = $('xtb-mode');
    if (mode) mode.value = normalizeMode(settings.returnMode);

    const sel = $('xtb-delay');
    if (sel) {
      const v = String(normalizeDelay(settings.returnDelay));
      sel.value = v;
      if (sel.value !== v) { // 存的是下拉里没有的自定义值
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = (Number(v) / 1000) + ' 秒';
        sel.appendChild(opt);
        sel.value = v;
      }
      const timed = normalizeMode(settings.returnMode) === 'timed';
      sel.disabled = !timed;
      sel.style.opacity = timed ? '1' : '0.45';
    }

    const hk = $('xtb-hotkey');
    if (hk && !recording) hk.value = hotkeyDisplayText();

    const hint = $('xtb-hotkey-hint');
    if (hint) hint.textContent = hotkeyHintText();
  }

  function saveSetting(key, value) {
    try { chrome.storage.sync.set({ [key]: value }); } catch (e) {}
  }

  function createPanel() {
    if ($('xtb-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'xtb-panel';
    panel.style.cssText = [
      'position:fixed', 'top:100px', 'right:30px', 'z-index:2147483647',
      'width:232px', 'background:#15202b', 'color:#fff',
      'border:1px solid #38444d', 'border-radius:10px',
      'font:13px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",Arial,sans-serif',
      'box-shadow:0 4px 16px rgba(0,0,0,.5)', 'user-select:none',
    ].join(';');

    panel.innerHTML = `
      <div id="xtb-drag" style="padding:8px 10px;cursor:move;background:#1d9bf0;border-radius:9px 9px 0 0;font-weight:600;">
        X 工具箱
      </div>
      <div style="padding:10px;">
        <button id="xtb-run" style="width:100%;padding:8px;border:none;border-radius:6px;background:#1d9bf0;color:#fff;font-size:13px;cursor:pointer;">
          执行
        </button>
        <label style="display:flex;align-items:center;gap:6px;margin-top:9px;font-size:12px;color:#8899a6;cursor:pointer;line-height:1.3;">
          <input id="xtb-return" type="checkbox" style="margin:0;cursor:pointer;">
          打开原图后自动回到本页
        </label>
        <label style="display:flex;align-items:center;gap:6px;margin-top:7px;font-size:12px;color:#8899a6;cursor:pointer;line-height:1.3;">
          <input id="xtb-video" type="checkbox" style="margin:0;cursor:pointer;">
          视频：点赞后自动下载
        </label>
        <label style="display:flex;align-items:center;gap:6px;margin-top:7px;font-size:12px;color:#8899a6;">
          回跳时机
          <select id="xtb-mode" style="margin-left:auto;background:#192734;color:#fff;border:1px solid #38444d;border-radius:5px;font-size:12px;padding:2px 4px;">
            <option value="timed">等一会儿再回跳</option>
            <option value="immediate">打开后立刻回跳</option>
          </select>
        </label>
        <label style="display:flex;align-items:center;gap:6px;margin-top:7px;font-size:12px;color:#8899a6;">
          等待时长
          <select id="xtb-delay" style="margin-left:auto;background:#192734;color:#fff;border:1px solid #38444d;border-radius:5px;font-size:12px;padding:2px 4px;">
            <option value="300">0.3 秒</option>
            <option value="600">0.6 秒</option>
            <option value="800">0.8 秒</option>
            <option value="1000">1 秒</option>
            <option value="1500">1.5 秒</option>
            <option value="3000">3 秒</option>
          </select>
        </label>
        <div style="margin-top:8px;font-size:12px;color:#8899a6;">页面快捷键</div>
        <input id="xtb-hotkey" readonly style="width:100%;margin-top:4px;box-sizing:border-box;background:#192734;color:#fff;border:1px solid #38444d;border-radius:5px;padding:4px 6px;font-size:12px;cursor:pointer;text-align:center;">
        <div id="xtb-hotkey-hint" style="margin-top:5px;font-size:11px;color:#6b7d8a;line-height:1.35;"></div>
        <div id="xtb-status" style="margin-top:8px;font-size:12px;color:#8899a6;">待机中</div>
      </div>`;

    document.body.appendChild(panel);

    const cb = panel.querySelector('#xtb-return');
    cb.addEventListener('change', () => {
      settings.autoReturn = cb.checked;
      saveSetting('autoReturn', cb.checked);
      log('自动回到本页：', cb.checked);
    });

    const cbv = panel.querySelector('#xtb-video');
    cbv.addEventListener('change', () => {
      settings.videoDownload = cbv.checked;
      saveSetting('videoDownload', cbv.checked);
      log('视频自动下载：', cbv.checked);
      setStatus(cbv.checked ? '视频：点赞后自动点下载' : '视频：只点赞，不下载');
    });

    const mode = panel.querySelector('#xtb-mode');
    mode.addEventListener('change', () => {
      settings.returnMode = normalizeMode(mode.value);
      saveSetting('returnMode', settings.returnMode);
      log('回跳时机：', settings.returnMode);
      syncUI();
      setStatus(settings.returnMode === 'immediate' ? '打开原图后立刻回跳' : '等待 ' + settings.returnDelay + ' ms 后回跳');
    });

    const sel = panel.querySelector('#xtb-delay');
    sel.addEventListener('change', () => {
      settings.returnDelay = normalizeDelay(sel.value);
      saveSetting('returnDelay', settings.returnDelay);
      log('切回延迟：', settings.returnDelay, 'ms');
      setStatus('切回延迟 ' + settings.returnDelay + ' ms');
    });

    /* --- 快捷键录制 --- */
    const hk = panel.querySelector('#xtb-hotkey');
    hk.addEventListener('focus', () => {
      recording = true;
      hk.value = '请按组合键…';
    });
    hk.addEventListener('blur', () => {
      recording = false;
      syncUI();
    });
    hk.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') { recording = false; hk.blur(); syncUI(); return; } // 允许 Tab 离开
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { recording = false; hk.blur(); syncUI(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        settings.pageHotkey = 'off';
        saveSetting('pageHotkey', 'off');
        recording = false;
        hk.blur();
        syncUI();
        setStatus('已关闭页面内快捷键');
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // 只按了修饰键，继续等
      settings.pageHotkey = combo;
      saveSetting('pageHotkey', combo);
      recording = false;
      hk.blur();
      syncUI();
      setStatus('页面快捷键：' + combo);
      log('页面快捷键改为', combo);
    });
    // 屏蔽冒泡到 X 页面，避免录制时触发站点快捷键
    ['keypress', 'keyup'].forEach((t) => hk.addEventListener(t, (e) => { e.stopPropagation(); }, true));

    // 拖动
    const header = panel.querySelector('#xtb-drag');
    let dragging = false, sx = 0, sy = 0, sl = 0, st = 0;

    header.addEventListener('mousedown', (e) => {
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect();
      sl = r.left; st = r.top;
      panel.style.right = 'auto';
      panel.style.left = sl + 'px';
      panel.style.top = st + 'px';
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = sl + e.clientX - sx + 'px';
      panel.style.top = st + e.clientY - sy + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });

    panel.querySelector('#xtb-run').addEventListener('click', () => start());

    syncUI();
  }

  function start() {
    if (running) { log('流程正在执行中，忽略本次触发'); return; }
    running = true;
    session++;
    returned = false;
    hiddenAfterClick = false;
    clickedAt = 0;

    if (runTimer) { clearTimeout(runTimer); runTimer = null; }
    stopReturnPoll();

    const btn = $('xtb-run');
    if (btn) {
      btn.disabled = true;
      btn.style.opacity = '0.6';
      btn.textContent = '执行中…';
    }
    setStatus('启动流程…');
    log('脚本启动 (session ' + session + ')');
    step1();
  }

  /* ---------- 启动 ---------- */
  function boot() {
    if (!document.body) { setTimeout(boot, 100); return; }
    loadSettings(() => {
      refreshHotkeyInfo(() => createPanel());
    });
  }
  boot();
})();
