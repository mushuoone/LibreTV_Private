/*!
 * 源健康守卫（P3）
 *
 * 两条规则，默认开启：
 *  1) 测试响应 > 2 s：自动停用该源一段时间（默认 30 分钟），设置页会显示「已停用」。
 *     只对「测试可用性 / 一键测速」生效，普通搜索不会触发，避免误伤。
 *  2) 播放卡顿 > 2 s：自动点「切换资源」，并在换源面板里选第一个可用的其他源。
 *     有冷却与次数上限，避免多个源都慢时来回跳。
 *
 * 可调开关（localStorage，改完刷新页面生效）：
 *  ltv-slow-ms          测试超过多少毫秒算慢，默认 2000
 *  ltv-slow-disable-min 慢源停用多少分钟，默认 30
 *  ltv-test-only        默认 1；设为 0 时，搜索/详情测速超标也会停用
 *  ltv-stall-ms         播放卡顿多少毫秒后换源，默认 2000
 *  ltv-auto-switch      设为 0 关闭播放自动换源
 *
 * 调试：地址加 ?ltvdebug=1 或 localStorage.setItem('ltv-guard-debug','1')。
 */
(function () {
  'use strict';

  if (window.__ltvSourceGuard) return;
  window.__ltvSourceGuard = true;

  var SETTINGS_KEY = 'libretv-settings';
  var SWITCH_STATE_KEY = 'ltv-auto-switch-state';
  var DEBUG = /[?&]ltvdebug=1/.test(location.search);
  try { DEBUG = DEBUG || localStorage.getItem('ltv-guard-debug') === '1'; } catch (e) {}

  function log() {
    if (!DEBUG) return;
    try {
      var args = Array.prototype.slice.call(arguments);
      args.unshift('[guard]');
      console.log.apply(console, args);
    } catch (e) {}
  }

  function num(name, def) {
    try {
      var v = parseInt(localStorage.getItem(name), 10);
      return isNaN(v) ? def : Math.max(0, v);
    } catch (e) { return def; }
  }

  function off(name) {
    try { return localStorage.getItem(name) === '0'; } catch (e) { return false; }
  }

  /* ---------------- 轻提示 ---------------- */
  var toastTimer = null;
  function toast(text) {
    try {
      var el = document.getElementById('ltv-guard-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ltv-guard-toast';
        el.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:200;' +
          'max-width:92vw;padding:8px 14px;border-radius:10px;background:rgba(20,20,22,.92);color:#fff;' +
          'font-size:12px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,.28);pointer-events:none;' +
          'transition:opacity .25s;opacity:0;';
        el.textContent = text;
        document.body.appendChild(el);
      }
      el.textContent = text;
      el.style.opacity = '1';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { el.style.opacity = '0'; }, 4200);
    } catch (e) {}
  }

  /* ---------------- 规则一：测试 > 2s 自动停用 ----------------
   * 上游把测试结果写进 zustand 持久化存储（localStorage 的 libretv-settings），
   * 这里只观察 sourceHealth 字段，不依赖压缩后的内部模块。
   */
  var lastRaw = '';
  var lastTestAt = 0;

  function hookTestRequest() {
    if (!window.fetch) return;
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var isTest = url.indexOf('/api/source/test') >= 0;
      if (isTest) {
        lastTestAt = Date.now();
        log('检测到测速请求', url);
      }
      var p = origFetch.apply(this, arguments);
      if (isTest) {
        try {
          p.then(function () { lastTestAt = Date.now(); }, function () { lastTestAt = Date.now(); });
        } catch (e) {}
      }
      return p;
    };
  }

  function scanHealth() {
    var raw;
    try { raw = localStorage.getItem(SETTINGS_KEY); } catch (e) { return; }
    if (!raw || raw === lastRaw) return;
    lastRaw = raw;

    var obj;
    try { obj = JSON.parse(raw); } catch (e) { return; }
    if (!obj || !obj.state || !obj.state.sourceHealth) return;

    var slowMs = num('ltv-slow-ms', 2000);
    var disableMs = num('ltv-slow-disable-min', 30) * 60000;
    var now = Date.now();
    var testOnly = !off('ltv-test-only');
    if (testOnly && (!lastTestAt || now - lastTestAt > 15000)) return;

    var health = obj.state.sourceHealth;
    var hit = [];
    var changed = false;

    for (var key in health) {
      if (!Object.prototype.hasOwnProperty.call(health, key)) continue;
      var h = health[key];
      if (!h || !h.ok || typeof h.ms !== 'number' || h.ms <= slowMs) continue;
      if (h.permanent) continue;
      if (h.slowAuto && h.disabledUntil && h.disabledUntil > now) continue;   // 已经按本规则停用
      if (h.disabledUntil && h.disabledUntil - now > disableMs) continue;    // 已有更长的停用，不覆盖

      h.slowAuto = true;
      h.slowMs = h.ms;
      h.disabledUntil = now + disableMs;
      h.timestamp = now;
      changed = true;
      hit.push(key + ' ' + h.ms + 'ms');
    }

    if (!changed) return;

    var out = JSON.stringify(obj);
    try {
      localStorage.setItem(SETTINGS_KEY, out);
      lastRaw = out;
    } catch (e) { return; }

    // 让同页的 zustand 立即重新水合，否则要刷新才生效
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        key: SETTINGS_KEY, newValue: out, storageArea: localStorage
      }));
    } catch (e) {}

    log('已自动停用', hit, '停用 ' + (disableMs / 60000) + ' 分钟');
    toast('源响应超过 ' + (slowMs / 1000) + 's，已自动停用 ' + (disableMs / 60000) + ' 分钟：' + hit.join('、'));
  }

  /* ---------------- 规则二：播放卡顿 > 2s 自动换源 ---------------- */
  var video = null;
  var playedOnce = false;
  var lastTime = 0;
  var lastAdvance = 0;
  var switching = false;
  var switchCount = 0;
  var lastSwitchAt = 0;
  var switchStartTime = 0;
  var dialogSeen = false;

  function norm(s) {
    return String(s || '').replace(/\s+/g, '');
  }

  function findButton(root, text) {
    var list = (root || document).querySelectorAll('button');
    for (var i = 0; i < list.length; i++) {
      if (norm(list[i].textContent) === text) return list[i];
    }
    return null;
  }

  function closeDialog(dlg) {
    if (!dlg) return;
    var close = dlg.querySelector('button[aria-label="关闭"]');
    if (close) { close.click(); return; }
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    } catch (e) {}
  }

  function readSwitchState() {
    try {
      var st = JSON.parse(sessionStorage.getItem(SWITCH_STATE_KEY) || '{}');
      if (!st || typeof st !== 'object') st = {};
      if (!st.ts || Date.now() - st.ts > 10 * 60000) st = { n: 0, ts: Date.now() };
      return st;
    } catch (e) { return { n: 0, ts: Date.now() }; }
  }

  function bumpSwitchState(st) {
    try { sessionStorage.setItem(SWITCH_STATE_KEY, JSON.stringify(st)); } catch (e) {}
  }

  function maybeAutoSwitch(stallMs) {
    if (switching || switchCount >= 2 || off('ltv-auto-switch')) return;
    if (Date.now() - lastSwitchAt < 15000) return;
    if (document.querySelector('[role="dialog"]')) return;
    if (!video || video.paused || video.ended) return;

    var st = readSwitchState();
    if (st.n >= 3) {
      log('10 分钟内已自动换源 3 次，停止继续切换');
      return;
    }

    var trigger = findButton(document, '切换资源');
    if (!trigger) return;

    switching = true;
    switchCount++;
    lastSwitchAt = Date.now();
    switchStartTime = video.currentTime || 0;
    dialogSeen = false;
    st.n++;
    st.ts = Date.now();
    bumpSwitchState(st);

    toast('当前源卡顿 ' + (Math.round(stallMs / 100) / 10) + 's，正在自动换源…');
    log('触发自动换源，卡顿', stallMs, 'ms');
    try { trigger.click(); } catch (e) { switching = false; return; }

    waitForDialog(0);
  }

  function waitForDialog(step) {
    if (!switching) return;
    if (step > 50) {   // 约 20s
      switching = false;
      toast('自动换源超时：没有找到可用的其他源');
      return;
    }

    var dlg = document.querySelector('[role="dialog"][aria-label^="换源"]');
    if (dlg) {
      dialogSeen = true;
      if (norm(dlg.textContent).indexOf('未找到同名资源') >= 0) {
        closeDialog(dlg);
        switching = false;
        toast('没有找到其他可用源，保持当前播放');
        return;
      }

      var apply = findButton(dlg, '切换到此源');
      if (apply && !apply.disabled) {
        // 搜索期间如果播放进度已经恢复，就不打扰用户
        if (video && !video.paused && !video.ended && video.currentTime > switchStartTime + 0.3) {
          closeDialog(dlg);
          switching = false;
          log('卡顿已恢复，取消自动换源');
          return;
        }
        try { apply.click(); } catch (e) {}
        switching = false;
        toast('已自动切换到其他源');
        return;
      }
    } else if (dialogSeen && step > 3) {
      // 面板被用户手动关掉，不再继续等
      switching = false;
      log('换源面板已关闭，取消自动换源');
      return;
    }

    setTimeout(function () { waitForDialog(step + 1); }, 400);
  }

  function attachVideo(v) {
    if (!v || v === video) return;
    video = v;
    playedOnce = !v.paused && v.currentTime > 0;
    lastTime = v.currentTime || 0;
    lastAdvance = Date.now();

    v.addEventListener('playing', function () {
      playedOnce = true;
      lastAdvance = Date.now();
    });
    v.addEventListener('play', function () { lastAdvance = Date.now(); });
    v.addEventListener('pause', function () { lastAdvance = Date.now(); });
    v.addEventListener('emptied', function () {
      playedOnce = false;
      switching = false;
      lastTime = v.currentTime || 0;
      lastAdvance = Date.now();
    });
    log('已接管 video');
  }

  function findVideo() {
    var v = document.querySelector('video');
    if (v) attachVideo(v);
  }

  function watchVideo() {
    findVideo();
    try {
      var mo = new MutationObserver(findVideo);
      mo.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}

    var stallMs = num('ltv-stall-ms', 2000);
    setInterval(function () {
      var v = video || document.querySelector('video');
      if (!v) return;
      if (v !== video) attachVideo(v);

      var cur = v.currentTime || 0;
      if (cur > lastTime + 0.01) {
        lastTime = cur;
        lastAdvance = Date.now();
        return;
      }
      if (v.paused || v.ended || v.seeking || !playedOnce) return;

      var stuck = Date.now() - lastAdvance;
      if (stuck >= Math.max(500, stallMs)) {
        lastAdvance = Date.now();
        maybeAutoSwitch(stuck);
      }
    }, 500);
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    try { hookTestRequest(); } catch (e) {}
    try { scanHealth(); setInterval(scanHealth, 1000); } catch (e) {}
    try {
      if (location.pathname.indexOf('/watch') === 0) watchVideo();
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
