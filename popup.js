'use strict';

const DEFAULTS = {
  autoReturn: true,
  armOnManual: true,
  returnDelay: 1000,
  returnMode: 'timed',
  pageHotkey: 'auto',
  videoDownload: true,
  autoScroll: true,
};
const DEFAULT_HOTKEY = 'Alt+Shift+X';
const $ = (id) => document.getElementById(id);

function setStatus(text, color) {
  const el = $('status');
  el.textContent = text || '';
  el.style.color = color || '#536471';
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}
function isX(url) {
  const h = hostOf(url);
  return h === 'x.com' || h === 'twitter.com' || h === 'www.x.com' || h === 'www.twitter.com';
}
function normalizeDelay(v) {
  const n = Number(v);
  if (!isFinite(n)) return DEFAULTS.returnDelay;
  return Math.max(0, Math.min(3000, Math.round(n)));
}
function normalizeMode(v) {
  return v === 'timed' ? 'timed' : 'immediate';
}

/* ---------- 读设置 ---------- */
let cfg = Object.assign({}, DEFAULTS);

function loadSettings() {
  chrome.storage.sync.get(DEFAULTS, (s) => {
    cfg = Object.assign({}, DEFAULTS, s || {});
    cfg.returnDelay = normalizeDelay(cfg.returnDelay);
    cfg.returnMode = normalizeMode(cfg.returnMode);
    if (!cfg.pageHotkey) cfg.pageHotkey = DEFAULTS.pageHotkey;
    render();
  });
}

function render() {
  $('autoReturn').checked = cfg.autoReturn !== false;
  $('armOnManual').checked = cfg.armOnManual !== false;
  $('videoDownload').checked = cfg.videoDownload !== false;

  $('returnMode').value = normalizeMode(cfg.returnMode);

  const sel = $('returnDelay');
  const v = String(cfg.returnDelay);
  sel.value = v;
  if (sel.value !== v) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = (Number(v) / 1000) + ' 秒';
    sel.appendChild(opt);
    sel.value = v;
  }
  const timed = normalizeMode(cfg.returnMode) === 'timed';
  sel.disabled = !timed;
  sel.style.opacity = timed ? '1' : '0.45';

  renderKeys();
  renderDiag();
}

/* ---------- 快捷键展示 ---------- */
function effectivePageHotkey(browserShortcut) {
  const mode = String(cfg.pageHotkey == null ? 'auto' : cfg.pageHotkey);
  if (mode === 'off') return '';
  if (mode === 'auto') return browserShortcut ? '' : DEFAULT_HOTKEY;
  return mode;
}

function renderKeys() {
  chrome.commands.getAll((cmds) => {
    void chrome.runtime.lastError;
    const map = {};
    (cmds || []).forEach((c) => { map[c.name] = c.shortcut || ''; });
    const runSc = map['run-flow'] || '';
    const toggleSc = map['toggle-auto-return'] || '';
    const pageHotkey = effectivePageHotkey(runSc);

    const rows = [];
    rows.push('执行流程：<b>' + (runSc ? esc(runSc) : '未注册') + '</b>');
    rows.push('开关自动回跳：<b>' + (toggleSc ? esc(toggleSc) : '未注册') + '</b>');
    rows.push('页面内快捷键：' + (pageHotkey ? '<b>' + esc(pageHotkey) + '</b>' : '未启用'));
    if (!runSc) {
      rows.push('<span style="color:#f4212e">浏览器级快捷键没注册上（可能冲突），已自动改用页面内快捷键。</span>');
    }
    $('keys').innerHTML = rows.join('<br>');
  });
}

/* ---------- 诊断：最近一次动作 ---------- */
function renderDiag() {
  const el = $('diag');
  if (!el) return;
  try {
    chrome.runtime.sendMessage({ type: 'diag' }, (res) => {
      void chrome.runtime.lastError;
      const d = res && res.diag;
      if (!d) { el.textContent = '最近一次动作：暂无'; return; }
      const t = new Date(d.at || Date.now());
      const hh = String(t.getHours()).padStart(2, '0');
      const mm = String(t.getMinutes()).padStart(2, '0');
      const ss = String(t.getSeconds()).padStart(2, '0');
      el.textContent = '最近一次动作（' + hh + ':' + mm + ':' + ss + '）：' + d.text;
    });
  } catch (e) {
    el.textContent = '最近一次动作：暂无';
  }
}

/* ---------- 交互 ---------- */
$('returnMode').addEventListener('change', (e) => {
  cfg.returnMode = normalizeMode(e.target.value);
  chrome.storage.sync.set({ returnMode: cfg.returnMode });
  render();
  setStatus(cfg.returnMode === 'immediate' ? '打开原图后立刻回跳' : '等待 ' + cfg.returnDelay + ' ms 后回跳', '#00ba7c');
});

$('autoReturn').addEventListener('change', (e) => {
  cfg.autoReturn = e.target.checked;
  chrome.storage.sync.set({ autoReturn: e.target.checked });
});
$('armOnManual').addEventListener('change', (e) => {
  cfg.armOnManual = e.target.checked;
  chrome.storage.sync.set({ armOnManual: e.target.checked });
});
$('videoDownload').addEventListener('change', (e) => {
  cfg.videoDownload = e.target.checked;
  chrome.storage.sync.set({ videoDownload: e.target.checked });
  setStatus(e.target.checked ? '视频：点赞后自动点下载' : '视频：只点赞，不下载', '#00ba7c');
});
$('returnDelay').addEventListener('change', (e) => {
  cfg.returnDelay = normalizeDelay(e.target.value);
  chrome.storage.sync.set({ returnDelay: cfg.returnDelay });
  setStatus('切回延迟 ' + cfg.returnDelay + ' ms', '#00ba7c');
});

$('openKeys').addEventListener('click', () => {
  try {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    setStatus('请手动打开 chrome://extensions/shortcuts', '#f4212e');
  }
});

$('run').addEventListener('click', () => {
  chrome.tabs.query({}, (tabs) => {
    void chrome.runtime.lastError;
    const xs = (tabs || []).filter((t) => isX(t.url || t.pendingUrl || ''));
    if (!xs.length) {
      setStatus('请先在 X(Twitter) 页面打开', '#f4212e');
      return;
    }
    const active = xs.find((t) => t.active);
    let target = active;
    if (!target) {
      xs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      target = xs[0];
    }

    chrome.tabs.update(target.id, { active: true }, () => {
      void chrome.runtime.lastError;
      chrome.tabs.sendMessage(target.id, { type: 'run' }, () => {
        if (chrome.runtime.lastError) {
          setStatus('页面还没准备好，刷新一下再试', '#f4212e');
          return;
        }
        setStatus('已发送指令：点赞 → 图片开原图 / 视频点下载', '#00ba7c');
        setTimeout(() => window.close(), 600);
      });
    });
  });
});

/* ---------- 外部（快捷键/面板）改了设置也要跟着刷新 ---------- */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  let dirty = false;
  if (changes.autoReturn) { cfg.autoReturn = changes.autoReturn.newValue !== false; dirty = true; }
  if (changes.armOnManual) { cfg.armOnManual = changes.armOnManual.newValue !== false; dirty = true; }
  if (changes.returnDelay) { cfg.returnDelay = normalizeDelay(changes.returnDelay.newValue); dirty = true; }
  if (changes.returnMode) { cfg.returnMode = normalizeMode(changes.returnMode.newValue); dirty = true; }
  if (changes.videoDownload) { cfg.videoDownload = changes.videoDownload.newValue !== false; dirty = true; }
  if (changes.pageHotkey) { cfg.pageHotkey = changes.pageHotkey.newValue || DEFAULTS.pageHotkey; dirty = true; }
  if (dirty) render();
});

loadSettings();
