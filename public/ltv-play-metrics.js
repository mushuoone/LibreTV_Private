/*!
 * LibreTV 播放流畅度度量（P0）
 * 只做观测，不改播放逻辑：
 *   - 起播耗时（页面开始 → 第一帧 playing）
 *   - 卡顿时长 / 卡顿次数（waiting → playing 区间）
 *   - 观看时长、卡顿率
 *   - 分片实测速率（PerformanceResourceTiming，中位数 KB/s）
 *   - 失败次数（video error / 分片失败）
 * 记录写在 localStorage（最近 30 条），主页右下角「流畅度」按钮查看。
 */
(function () {
  'use strict';

  if (window.__LTV_METRICS__) return;
  window.__LTV_METRICS__ = true;

  var STORE = 'ltv-play-metrics-v1';
  var MAX = 30;
  var t0 = performance.now();
  var isWatch = location.pathname.indexOf('/watch') === 0;

  /* ---------------- 存储 ---------------- */
  function readAll() {
    try {
      var raw = localStorage.getItem(STORE);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writeAll(arr) {
    try { localStorage.setItem(STORE, JSON.stringify(arr.slice(-MAX))); } catch (e) {}
  }

  function pushRecord(rec) {
    var arr = readAll();
    arr.push(rec);
    writeAll(arr);
  }

  /* ---------------- 播放页采集 ---------------- */
  var rec = {
    ts: Date.now(),
    title: decodeURIComponent((location.search.match(/[?&]title=([^&]*)/) || [])[1] || '') || document.title,
    ttff: null,
    stalls: 0,
    stallMs: 0,
    watched: 0,
    speeds: [],
    playlistMs: null,
    fails: 0
  };
  var video = null;
  var playStart = null;
  var lastTime = 0;
  var saved = false;

  function attach(v) {
    if (video || !v) return;
    video = v;

    v.addEventListener('loadedmetadata', function () {
      if (rec.ttff == null) rec.ttff = Math.round(performance.now() - t0);
    });
    v.addEventListener('playing', function () {
      if (playStart) { rec.stallMs += performance.now() - playStart; rec.stalls++; playStart = null; }
      if (rec.ttff == null) rec.ttff = Math.round(performance.now() - t0);
    });
    v.addEventListener('waiting', function () {
      if (rec.ttff == null) return;
      if (!playStart) playStart = performance.now();
    });
    v.addEventListener('stalled', function () {
      if (rec.ttff == null) return;
      if (!playStart) playStart = performance.now();
    });
    v.addEventListener('timeupdate', function () {
      var cur = v.currentTime || 0;
      var d = cur - lastTime;
      if (d > 0 && d < 2) rec.watched += d;
      lastTime = cur;
    });
    v.addEventListener('error', function () { rec.fails++; });
    v.addEventListener('ended', function () { flush(); });
  }

  function findVideo() {
    var v = document.querySelector('video');
    if (v) { attach(v); return true; }
    return false;
  }

  /* 分片/播放列表请求耗时 */
  function observeResources() {
    if (!window.PerformanceObserver) return;
    try {
      var po = new PerformanceObserver(function (list) {
        var items = list.getEntries();
        for (var i = 0; i < items.length; i++) {
          var e = items[i];
          var name = e.name || '';
          if (name.indexOf('/api/proxy') < 0 && !/\.(ts|m4s|mp4|m3u8)(\?|$)/.test(name)) continue;
          var kb = (e.transferSize || 0) / 1024;
          var sec = (e.duration || 0) / 1000;
          if (/\.m3u8|\/(index|mixed)\.m3u8/i.test(name) || (name.indexOf('api/proxy') >= 0 && kb < 40)) {
            if (rec.playlistMs == null) rec.playlistMs = Math.round(e.duration || 0);
          }
          if (kb >= 40 && sec > 0) rec.speeds.push(Math.round(kb / sec));
        }
      });
      po.observe({ entryTypes: ['resource'] });
    } catch (e) {}
  }

  function median(list) {
    if (!list.length) return 0;
    var a = list.slice().sort(function (x, y) { return x - y; });
    return a[Math.floor(a.length / 2)];
  }

  function flush() {
    if (saved || !isWatch) return;
    if (rec.fails > 0 && rec.ttff == null) {
      // 起播都没成功：单独记一条失败，方便统计「打不开的片」
      saved = true;
      rec.verdict = 'bad';
      rec.note = '起播失败';
      rec.watched = 0;
      rec.speed = 0;
      delete rec.speeds;
      pushRecord(rec);
      return;
    }
    if (rec.ttff == null && rec.watched < 3) return;
    saved = true;
    if (playStart && rec.ttff != null) { rec.stallMs += performance.now() - playStart; rec.stalls++; }
    rec.watched = Math.round(rec.watched);
    rec.speed = median(rec.speeds);
    rec.speedN = rec.speeds.length;
    delete rec.speeds;
    rec.verdict = verdictOf(rec);
    pushRecord(rec);
  }

  function verdictOf(r) {
    var ttff = r.ttff || 99999;
    var rate = r.watched > 0 ? (r.stallMs / (r.watched * 1000)) * 100 : (r.stallMs > 0 ? 100 : 0);
    if (ttff <= 3000 && rate <= 1) return 'good';
    if (ttff <= 6000 && rate <= 3) return 'ok';
    return 'bad';
  }

  /* ---------------- 主页面板 ---------------- */
  function fmtMs(ms) {
    if (ms == null) return '—';
    return ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
  }

  function buildPanel() {
    var arr = readAll();
    var wrap = document.createElement('div');
    wrap.className = 'ltv-metrics-sheet';
    wrap.addEventListener('click', function (e) { if (e.target === wrap) document.body.removeChild(wrap); });

    var panel = document.createElement('div');
    panel.className = 'ltv-metrics-panel';

    var h = document.createElement('div');
    h.className = 'ltv-metrics-head';
    h.textContent = '观看流畅度（最近 ' + arr.length + ' 次）';
    panel.appendChild(h);

    if (!arr.length) {
      var p = document.createElement('p');
      p.className = 'ltv-metrics-empty';
      p.textContent = '还没有记录。看一段视频后回来这里就能看到起播耗时、卡顿率与分片速率。';
      panel.appendChild(p);
    } else {
      var avgT = 0, nT = 0, avgRate = 0, nR = 0, avgSp = 0, nS = 0;
      arr.forEach(function (r) {
        if (r.ttff != null) { avgT += r.ttff; nT++; }
        if (r.watched > 0) { avgRate += (r.stallMs / (r.watched * 1000)) * 100; nR++; }
        if (r.speed) { avgSp += r.speed; nS++; }
      });
      var sum = document.createElement('div');
      sum.className = 'ltv-metrics-sum';
      sum.textContent = '平均起播 ' + (nT ? fmtMs(avgT / nT) : '—') +
        '　平均卡顿率 ' + (nR ? (avgRate / nR).toFixed(1) + '%' : '—') +
        '　平均分片速率 ' + (nS ? Math.round(avgSp / nS) + ' KB/s' : '—');
      panel.appendChild(sum);

      var table = document.createElement('div');
      table.className = 'ltv-metrics-table';
      var head = document.createElement('div');
      head.className = 'ltv-metrics-row is-head';
      ['时间', '片名', '起播', '卡顿率', '分片'].forEach(function (t) {
        var c = document.createElement('span');
        c.textContent = t;
        head.appendChild(c);
      });
      table.appendChild(head);

      arr.slice().reverse().forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'ltv-metrics-row ' + (r.verdict === 'good' ? 'is-good' : r.verdict === 'ok' ? 'is-ok' : 'is-bad');
        var rate = r.watched > 0 ? ((r.stallMs / (r.watched * 1000)) * 100).toFixed(1) + '%' : '—';
        var d = new Date(r.ts);
        [('' + (d.getMonth() + 1)).padStart(2, '0') + '/' + ('' + d.getDate()).padStart(2, '0') + ' ' +
          ('' + d.getHours()).padStart(2, '0') + ':' + ('' + d.getMinutes()).padStart(2, '0'),
          (r.title || '').slice(0, 14),
          fmtMs(r.ttff),
          rate,
          r.speed ? r.speed + ' KB/s' : '—'
        ].forEach(function (t) {
          var c = document.createElement('span');
          c.textContent = t;
          row.appendChild(c);
        });
        table.appendChild(row);
      });
      panel.appendChild(table);

      var tip = document.createElement('p');
      tip.className = 'ltv-metrics-empty';
      tip.textContent = '绿=达标（≤3 s / ≤1%）　黄=可用（≤6 s / ≤3%）　红=不达标。数据只存在本机浏览器。';
      panel.appendChild(tip);
    }

    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'ltv-metrics-close';
    close.textContent = '关闭';
    close.addEventListener('click', function () { document.body.removeChild(wrap); });
    panel.appendChild(close);

    wrap.appendChild(panel);
    document.body.appendChild(wrap);
  }

  function injectStyle() {
    if (document.getElementById('ltv-metrics-style')) return;
    var css = [
      '.ltv-metrics-btn{position:fixed;right:14px;bottom:14px;z-index:110;display:inline-flex;align-items:center;gap:6px;',
      ' border:1px solid rgb(var(--c-line));background:rgb(var(--c-surface-raised));color:rgb(var(--c-content));',
      ' border-radius:9999px;padding:8px 14px;font-size:12px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.18);}',
      '.ltv-metrics-sheet{position:fixed;inset:0;z-index:130;display:flex;align-items:center;justify-content:center;',
      ' padding:16px;background:rgba(0,0,0,.55);}',
      '.ltv-metrics-panel{width:100%;max-width:560px;max-height:86vh;overflow:auto;border-radius:14px;',
      ' background:rgb(var(--c-surface));border:1px solid rgb(var(--c-line));padding:16px;box-shadow:0 20px 60px rgba(0,0,0,.35);}',
      '.ltv-metrics-head{font-size:15px;font-weight:600;color:rgb(var(--c-content));margin-bottom:8px;}',
      '.ltv-metrics-sum{font-size:12px;color:rgb(var(--c-muted));margin-bottom:10px;line-height:1.6;}',
      '.ltv-metrics-table{display:flex;flex-direction:column;gap:4px;}',
      '.ltv-metrics-row{display:grid;grid-template-columns:82px 1fr 62px 58px 72px;gap:6px;font-size:12px;',
      ' color:rgb(var(--c-content));padding:5px 6px;border-radius:6px;}',
      '.ltv-metrics-row.is-head{color:rgb(var(--c-faint));font-size:11px;background:transparent;}',
      '.ltv-metrics-row.is-good{background:rgba(34,197,94,.10);}',
      '.ltv-metrics-row.is-ok{background:rgba(245,158,11,.10);}',
      '.ltv-metrics-row.is-bad{background:rgba(239,68,68,.10);}',
      '.ltv-metrics-empty{font-size:12px;color:rgb(var(--c-faint));line-height:1.7;margin:8px 0 0;}',
      '.ltv-metrics-close{display:block;width:100%;margin-top:12px;border:0;background:none;cursor:pointer;',
      ' padding:10px;font-size:13px;color:rgb(var(--c-faint));}'
    ].join('');
    var st = document.createElement('style');
    st.id = 'ltv-metrics-style';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function mountHomeButton() {
    if (location.search.indexOf('ltvmetricdemo') >= 0 && !readAll().length) {
      // 仅用于界面自检：写入一条样例记录
      pushRecord({
        ts: Date.now(), title: '样例：动作片A', ttff: 2800, stalls: 1, stallMs: 900,
        watched: 120, speed: 210, speedN: 14, fails: 0, verdict: 'good'
      });
      pushRecord({
        ts: Date.now() - 3600000, title: '样例：剧集B', ttff: 8400, stalls: 5, stallMs: 12000,
        watched: 300, speed: 32, speedN: 9, fails: 2, verdict: 'bad'
      });
    }
    if (document.querySelector('.ltv-metrics-btn')) return;
    if (!readAll().length) return;
    injectStyle();
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'ltv-metrics-btn';
    b.textContent = '流畅度';
    b.title = '查看最近几次观看的起播耗时与卡顿情况';
    b.addEventListener('click', function () { injectStyle(); buildPanel(); });
    document.body.appendChild(b);
  }

  /* ---------------- 启动 ---------------- */
  function startWatch() {
    observeResources();
    if (!findVideo()) {
      var mo = new MutationObserver(function () {
        if (findVideo()) mo.disconnect();
      });
      mo.observe(document.body, { childList: true, subtree: true });
      setTimeout(function () { findVideo(); }, 6000);
    }
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flush();
    });
  }

  function boot() {
    if (isWatch) startWatch();
    else setTimeout(mountHomeButton, 2000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
