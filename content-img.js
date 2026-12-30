/* ============================================================
   X 工具箱 · 图片标签页（pbs.twimg.com）
   1) 清理标题里的随机乱码，只保留分辨率
   2) 兜底上报：如果本页抢走了焦点，通知后台切回 X 标签页
   ============================================================ */
(function () {
  'use strict';
  if (window.__xtbImgLoaded) return;
  window.__xtbImgLoaded = true;

  const RE = /\(\s*\d+\s*[×xX*]\s*\d+\s*\)/;
  let lastTitle = '';

  function cleanTitle() {
    const title = document.title;
    if (!title) return;
    const m = title.match(RE);
    if (!m) return;
    const newTitle = m[0].replace(/\s+/g, '');
    if (title === newTitle) return;
    if (lastTitle === newTitle) return;
    lastTitle = newTitle;
    try { document.title = newTitle; } catch (e) {}
  }

  // document_start 时 documentElement 理论上存在，但图片页/异常文档下仍要兜底
  let observer = null;
  let timer = null;

  function startObserver() {
    if (observer) return;
    if (!document.documentElement) { setTimeout(startObserver, 50); return; }
    try {
      observer = new MutationObserver(() => cleanTitle());
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {}
  }

  function start() {
    startObserver();
    if (!timer) timer = setInterval(cleanTitle, 300);
    cleanTitle();
  }

  start();

  window.addEventListener('beforeunload', () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (observer) { observer.disconnect(); observer = null; }
  });

  /* ---------- 兜底回跳上报 ---------- */
  try {
    chrome.storage.sync.get({ autoReturn: true }, (s) => {
      if (chrome.runtime.lastError) return;
      if (!s || s.autoReturn === false) return;

      const report = () => {
        try {
          chrome.runtime.sendMessage({ type: 'imgLoaded' }, () => {
            void chrome.runtime.lastError;
          });
        } catch (e) {}
      };

      // 多点上报：切回被用户设置成延迟执行后，早先的上报可能已经过期
      [150, 700, 1500].forEach((ms) => setTimeout(report, ms));
    });
  } catch (e) {}
})();
