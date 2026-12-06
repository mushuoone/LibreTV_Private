/*!
 * LibreTV 主页片库浏览（电影 / 电视剧 / 动漫 / 纪录片）
 *
 * 筛选规则（已确认）：
 *  题材：电影/电视剧/动漫/纪录片（按 type_name 关键词归类）
 *  子分类：各源 ac=class 的叶子分类，单选，可为「全部」
 *  排序：最新（vod_time）/ 评分（vod_score）/ 名称（中文排序）
 *  分页：每页 20 条，上一页/下一页
 *
 * 性能策略（Phase 1）：
 *  1) 列表接口用 ac=list（19 字段，体积比 ac=videolist 小 75%~80%）
 *  2) 首屏不再等分类表：直接拉各源最新列表按类型归类，分类行延后出现
 *  3) 渐进渲染：哪个源先回就先出卡片，不等全部齐
 *  4) 结果缓存：题材|子分类|排序 为键，内存 + sessionStorage，5 分钟
 *  5) 空闲预取下一页
 *  6) /api/status 与分类表内存缓存，分类表后台预热
 */
(function () {
  'use strict';

  if (window.__LTV_LIB__) return;
  window.__LTV_LIB__ = true;

  var THEMES = [
    ['movie', '电影'],
    ['tv', '电视剧'],
    ['anime', '动漫'],
    ['doc', '纪录片']
  ];
  var LABEL = { movie: '电影', tv: '电视剧', anime: '动漫', doc: '纪录片', other: '其他' };
  var SORTS = [
    ['time', '最新'],
    ['score', '评分'],
    ['name', '名称']
  ];
  var CLASS_KEY = 'ltv-lib-class-v1';
  var PREF_KEY = 'ltv-lib-pref-v1';
  var CACHE_PREFIX = 'ltv-lib-cache-v2:';
  var CLASS_TTL = 12 * 3600 * 1000;
  var CACHE_TTL = 5 * 60 * 1000;
  var CACHE_MAX = 240;
  var PAGE_SIZE = 20;
  var MAX_ROUNDS = 3;

  /* ---------------- 状态 ---------------- */
  var theme = 'movie';
  var subName = '';
  var sortMode = 'time';
  var page = 1;
  var sources = [];
  var pool = [];
  var byName = {};
  var cursor = {};
  // sourceKey -> 'list' | 'video'（该源 ac=list 是否带封面），持久化，下次进站直接按对的接口拉
  var MODE_KEY = 'ltv-lib-srcmode-v1';
  var srcMode = (function () {
    try { return JSON.parse(localStorage.getItem(MODE_KEY) || '{}') || {}; } catch (e) { return {}; }
  })();
  function saveMode() {
    try { localStorage.setItem(MODE_KEY, JSON.stringify(srcMode)); } catch (e) {}
    // 源接口模式变了，之前的缓存里可能全是无封面条目，直接丢弃
    cacheMem = {};
    try {
      for (var i = sessionStorage.length - 1; i >= 0; i--) {
        var k = sessionStorage.key(i);
        if (k && k.indexOf(CACHE_PREFIX) === 0) sessionStorage.removeItem(k);
      }
    } catch (e) {}
  }
  var rr = {};
  var exhausted = false;
  var loading = false;
  var prefetching = false;
  var roundsUsed = 0;
  var emptyRounds = 0;
  var token = 0;
  var classMem = {};
  var classPromise = null;
  var subcats = [];
  var failed = {};
  var statusCache = null;
  var statusAt = 0;
  var cacheMem = {};
  var sectionEl = null;
  var gridEl = null;
  var statusEl = null;
  var subRowEl = null;
  var sortRowEl = null;
  var pagerEl = null;
  var prevBtn = null;
  var nextBtn = null;
  var pageInfoEl = null;
  var overlayEl = null;
  var log = [];
  var renderQueued = false;

  /* ---------------- 工具 ---------------- */
  function classify(name) {
    var t = String(name || '').replace(/\s+/g, '');
    if (!t) return 'other';
    if (/纪录|记录片|紀錄/.test(t)) return 'doc';
    if (/动漫|动画|動畫|卡通|番剧|新番|里番/.test(t)) return 'anime';
    if (/综艺|綜藝|娱乐|娛樂|演唱|访谈|脫口|脱口|新闻|新聞|体育|體育|生活|美食|旅游|旅遊|少儿|兒少|教育|游戏|遊戲|音乐|音樂|戏曲|戲曲|赛事|预告|預告|花絮|片花|特辑|特輯|幕后|幕後|解说|解說/.test(t)) return 'other';
    if (/片$/.test(t)) return 'movie';
    if (/剧|电视|電視/.test(t)) return 'tv';
    if (/电影|電影/.test(t)) return 'movie';
    return 'other';
  }

  var GENERIC = /^(电影|電影|电影片|電視電影|电视剧|電視劇|连续剧|連續劇|剧集|劇集|动漫|動漫|纪录片|紀錄片|记录片|综艺|綜藝|片|剧|劇)$/;

  function normKey(s) {
    return String(s || '').toLowerCase().replace(/[\s\u00b7:：\-—_()（）\[\]【】!！?？,，.。'"“”]/g, '');
  }

  function note(kind, msg) {
    log.push(kind + ': ' + msg);
    if (log.length > 40) log.shift();
  }

  function readPref() {
    try {
      var raw = localStorage.getItem(PREF_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  function writePref() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({ theme: theme, sort: sortMode }));
    } catch (e) {}
  }

  /* ---------------- 点播源 ---------------- */
  function readSettings() {
    try {
      var raw = localStorage.getItem('libretv-settings');
      return raw ? (JSON.parse(raw).state || {}) : {};
    } catch (e) { return {}; }
  }

  function fetchStatus() {
    if (statusCache && Date.now() - statusAt < 60000) return Promise.resolve(statusCache);
    return fetch('/api/status', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) { statusCache = s; statusAt = Date.now(); return s; })
      .catch(function () { return statusCache; });
  }

  function buildSources(status) {
    var st = readSettings();
    var byKey = {};
    var defaults = status && Array.isArray(status.defaultSources) ? status.defaultSources : [];
    var custom = Array.isArray(st.customAPIs) ? st.customAPIs : [];
    var adultFilter = st.yellowFilter !== false;
    function add(s) {
      if (!s || !s.key || !s.url) return;
      if (byKey[s.key]) return;
      if (adultFilter && s.isAdult === true) return;
      byKey[s.key] = { key: s.key, name: s.name || s.key, url: String(s.url) };
    }
    defaults.forEach(add);
    custom.forEach(add);
    var selected = Array.isArray(st.selectedKeys) ? st.selectedKeys : null;
    var keys = selected && selected.length ? selected : Object.keys(byKey);
    var out = [];
    keys.forEach(function (k) { if (byKey[k]) out.push(byKey[k]); });
    return out;
  }

  /* ---------------- 请求 ---------------- */
  function apiGet(url, ms) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms || 15000);
    return fetch('/api/proxy?url=' + encodeURIComponent(url), {
      signal: ctl.signal,
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (r) {
      if (!r.ok) {
        note('HTTP' + r.status, url.slice(0, 80));
        throw new Error('HTTP ' + r.status);
      }
      return r.text();
    }).then(function (t) {
      clearTimeout(timer);
      try { return JSON.parse(t); }
      catch (e2) {
        note('BADJSON', url.slice(0, 80));
        throw e2;
      }
    }, function (e) {
      clearTimeout(timer);
      note('FAIL', (e && e.name ? e.name + ' ' : '') + url.slice(0, 80));
      throw e;
    });
  }

  function withParams(base, qs) {
    return base + (base.indexOf('?') >= 0 ? '&' : '?') + qs;
  }

  function readClassCache() {
    try {
      var raw = localStorage.getItem(CLASS_KEY);
      return raw ? JSON.parse(raw) || {} : {};
    } catch (e) { return {}; }
  }

  function writeClassCache(obj) {
    try { localStorage.setItem(CLASS_KEY, JSON.stringify(obj)); } catch (e) {}
  }

  function classFor(src) {
    if (classMem[src.url]) return Promise.resolve(classMem[src.url]);
    var cache = readClassCache();
    var hit = cache[src.url];
    if (hit && Array.isArray(hit.c) && Date.now() - hit.t < CLASS_TTL) {
      classMem[src.url] = hit.c;
      return Promise.resolve(hit.c);
    }
    return apiGet(withParams(src.url, 'ac=class')).then(function (j) {
      var list = j && Array.isArray(j['class']) ? j['class'] : null;
      if (!list || !list.length) {
        var vids = j && Array.isArray(j.list) ? j.list : [];
        var map = {};
        list = [];
        for (var i = 0; i < vids.length; i++) {
          var v = vids[i];
          if (!v || v.type_id == null) continue;
          var tid = String(v.type_id);
          if (map[tid]) continue;
          map[tid] = 1;
          list.push({ type_id: tid, type_name: v.type_name });
        }
        note('CLASS-FALLBACK', src.name + ' 反推 ' + list.length + ' 个');
      }
      classMem[src.url] = list;
      if (list.length) {
        cache[src.url] = { t: Date.now(), c: list };
        writeClassCache(cache);
      }
      return list;
    }, function () {
      delete classMem[src.url];
      return [];
    });
  }

  function ensureClasses() {
    if (classPromise) return classPromise;
    classPromise = Promise.all(sources.map(classFor)).then(function (res) {
      subcats = buildSubcats(res);
      if (subRowEl) paintSub();
      // 分类到了以后用真实分类 ID 补齐首屏（此前只能用各源最新流兜底）
      if (started && sources.length && pool.length < page * PAGE_SIZE && !loading) {
        loadPage();
      }
      return subcats;
    });
    return classPromise;
  }

  function themeIds(src) {
    var cls = classMem[src.url] || [];
    var ids = [];
    var seen = {};
    for (var i = 0; i < cls.length; i++) {
      var c = cls[i];
      var id = c && c.type_id != null ? String(c.type_id) : '';
      if (!id || seen[id]) continue;
      if (classify(c.type_name) !== theme) continue;
      seen[id] = 1;
      ids.push(id);
    }
    return ids;
  }

  function buildSubcats(clsResults) {
    var map = {};
    var list = [];
    sources.forEach(function (src, i) {
      var cls = clsResults[i] || [];
      for (var j = 0; j < cls.length; j++) {
        var c = cls[j];
        var nm = String(c.type_name || '').trim();
        var id = c.type_id;
        if (!nm || id == null) continue;
        if (classify(nm) !== theme) continue;
        if (GENERIC.test(nm)) continue;
        if (!map[nm]) { map[nm] = { name: nm, ids: {} }; list.push(map[nm]); }
        map[nm].ids[src.url] = String(id);
      }
    });
    list.sort(function (a, b) {
      var d = Object.keys(b.ids).length - Object.keys(a.ids).length;
      return d !== 0 ? d : String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
    });
    return list;
  }

  function findSub(name) {
    for (var i = 0; i < subcats.length; i++) if (subcats[i].name === name) return subcats[i];
    return null;
  }

  /* ---------------- 缓存 ---------------- */
  function cacheId() {
    // 排序不参与键：换排序只是重排同一批数据，不需要重新请求
    return [theme, subName || '-'].join('|');
  }

  function snapshot() {
    var out = [];
    for (var i = 0; i < pool.length && i < CACHE_MAX; i++) {
      var it = pool[i];
      out.push({
        name: it.name, pic: it.pic, typeName: it.typeName, year: it.year, area: it.area,
        remarks: it.remarks, score: it.score, time: it.time, sources: it.sources
      });
    }
    return { t: Date.now(), items: out };
  }

  function saveCache() {
    if (pool.length < 5 || loading) return;
    var id = cacheId();
    var snap = snapshot();
    cacheMem[id] = snap;
    try { sessionStorage.setItem(CACHE_PREFIX + id, JSON.stringify(snap)); } catch (e) {}
  }

  function loadCache() {
    var id = cacheId();
    var hit = cacheMem[id];
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit;
    try {
      var raw = sessionStorage.getItem(CACHE_PREFIX + id);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (obj && obj.t && Date.now() - obj.t < CACHE_TTL && Array.isArray(obj.items)) {
        cacheMem[id] = obj;
        return obj;
      }
    } catch (e) {}
    return null;
  }

  function applyItems(list) {
    pool = [];
    byName = {};
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it || !it.name) continue;
      var key = normKey(it.name);
      if (!key || byName[key]) continue;
      byName[key] = it;
      pool.push(it);
    }
  }

  /* ---------------- 装载 ---------------- */
  function absorb(v, src) {
    var name = String(v.vod_name || '').trim();
    if (!name) return false;
    if (classify(v.type_name) !== theme) return false;
    var key = normKey(name);
    if (!key) return false;
    var ref = { key: src.key, name: src.name, vodId: String(v.vod_id == null ? '' : v.vod_id) };
    var hit = byName[key];
    if (hit) {
      if (!hit.pic && typeof v.vod_pic === 'string') hit.pic = v.vod_pic;
      if (!hit.year && v.vod_year) hit.year = String(v.vod_year);
      var dup = false;
      for (var i = 0; i < hit.sources.length; i++) {
        if (hit.sources[i].key === ref.key && hit.sources[i].vodId === ref.vodId) { dup = true; break; }
      }
      if (!dup) hit.sources.push(ref);
      return false;
    }
    var score = parseFloat(v.vod_douban_score || v.vod_score || '');
    var item = {
      name: name,
      pic: typeof v.vod_pic === 'string' ? v.vod_pic : '',
      typeName: typeof v.type_name === 'string' ? v.type_name : '',
      year: v.vod_year ? String(v.vod_year) : '',
      area: v.vod_area ? String(v.vod_area) : '',
      remarks: v.vod_remarks ? String(v.vod_remarks) : '',
      score: isFinite(score) ? score : 0,
      time: Date.parse(String(v.vod_time || '').replace(/-/g, '/')) || 0,
      sources: [ref]
    };
    byName[key] = item;
    pool.push(item);
    return true;
  }

  function nextQuery(src) {
    var id = null;
    if (subName) {
      var sc = findSub(subName);
      if (!sc || sc.ids[src.url] == null) return null;
      id = sc.ids[src.url];
    } else {
      var ids = themeIds(src);
      if (ids.length) {
        var i = rr[src.key] || 0;
        id = ids[i % ids.length];
        rr[src.key] = i + 1;
      }
    }
    var k = src.key + '|' + (id == null ? '' : id);
    var pg = (cursor[k] || 0) + 1;
    cursor[k] = pg;
    return { id: id, pg: pg };
  }

  /* 一轮 = 每源一个请求；谁先回谁先渲染 */
  function fetchRound(onProgress) {
    var my = token;
    var got = 0;
    var tasks = sources.map(function (src) {
      var q = nextQuery(src);
      if (!q) return Promise.resolve();
      // 封面优先：统一用 ac=videolist（实测部分源 ac=list 完全不返回 vod_pic，Feifan 0/20）
      var mode = 'video';
      var qs = 'ac=videolist&pg=' + q.pg;
      if (q.id != null) qs += '&t=' + encodeURIComponent(q.id);
      return apiGet(withParams(src.url, qs), 15000).then(function (j) {
        if (my !== token) return;
        var list = j && Array.isArray(j.list) ? j.list : [];
        var added = 0;
        var withPic = 0;
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].vod_pic) withPic++;
          if (absorb(list[i], src)) added++;
        }
        if (mode === 'list' && list.length >= 8 && withPic / list.length < 0.3) {
          srcMode[src.key] = 'video';
          saveMode();
          note('PIC-FALLBACK', src.name + ' 列表无封面，切 ac=videolist');
          // 回填已在池中的条目封面（同名片命中后会补 pic）
          for (var p = 1; p <= 2; p++) {
            (function (page) {
              var qs2 = 'ac=videolist&pg=' + page;
              if (q.id != null) qs2 += '&t=' + encodeURIComponent(q.id);
              apiGet(withParams(src.url, qs2), 15000).then(function (jj) {
                if (my !== token) return;
                var l2 = jj && Array.isArray(jj.list) ? jj.list : [];
                for (var k = 0; k < l2.length; k++) absorb(l2[k], src);
                if (onProgress) onProgress();
              }, function () {});
            })(p);
          }
        }
        got += added;
        if (added && onProgress) onProgress();
      }, function () {
        failed[src.key] = true;
      });
    });
    return Promise.all(tasks).then(function () { return got; });
  }

  function topUp(target, my, onProgress) {
    if (my !== token) return Promise.resolve();
    if (pool.length >= target || exhausted || roundsUsed >= MAX_ROUNDS) return Promise.resolve();
    roundsUsed++;
    var before = pool.length;
    return fetchRound(onProgress).then(function () {
      if (my !== token) return;
      if (pool.length === before) {
        emptyRounds++;
        if (emptyRounds >= 2) exhausted = true;
      } else {
        emptyRounds = 0;
      }
      return topUp(target, my, onProgress);
    });
  }

  function sortedPool() {
    var arr = pool.slice();
    if (sortMode === 'score') {
      arr.sort(function (a, b) {
        var d = (b.score || 0) - (a.score || 0);
        return d !== 0 ? d : (b.time || 0) - (a.time || 0);
      });
    } else if (sortMode === 'name') {
      arr.sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'); });
    } else {
      arr.sort(function (a, b) { return (b.time || 0) - (a.time || 0); });
    }
    return arr;
  }

  function currentSlice() {
    var arr = sortedPool();
    return { arr: arr, slice: arr.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) };
  }

  /* ---------------- 页面流程 ---------------- */
  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      render();
      renderPager(sortedPool().length);
    });
  }

  function loadPage() {
    var my = token;
    loading = true;
    roundsUsed = 0;
    emptyRounds = 0;
    setBusy(true);
    render();
    renderPager(sortedPool().length);
    setStatus(descText() + ' · 正在加载…');
    topUp(page * PAGE_SIZE, my, function () {
      queueRender();
      setStatus(descText() + ' · 已载入 ' + pool.length + ' 部，正在补齐…');
    }).then(function () {
      if (my !== token) return;
      loading = false;
      setBusy(false);
      render();
      var total = sortedPool().length;
      renderPager(total);
      var st = descText() + ' · 第 ' + page + ' 页 · 已载入 ' + total + ' 部';
      var failCount = Object.keys(failed).length;
      if (failCount) st += ' · ' + failCount + ' 个源无响应';
      if (currentSlice().slice.length < PAGE_SIZE && exhausted) st += ' · 已到底';
      setStatus(st);
      saveCache();
      schedulePrefetch();
    });
  }

  function switchFilter() {
    // 先用现有池做一次本地过滤 → 切分类/题材能立刻看到内容，再去后台补齐
    var prev = pool.slice();
    token++;
    page = 1;
    prefetching = false;
    loading = false;
    exhausted = false;
    pool = [];
    byName = {};
    cursor = {};
    rr = {};
    failed = {};
    roundsUsed = 0;
    emptyRounds = 0;
    writePref();
    var c = loadCache();
    if (c) {
      applyItems(c.items);
    } else if (prev.length) {
      var local = [];
      for (var i = 0; i < prev.length; i++) {
        var it = prev[i];
        var keep = subName ? it.typeName === subName : classify(it.typeName) === theme;
        if (keep) local.push(it);
      }
      if (local.length) applyItems(local);
    }
    render();
    renderPager(sortedPool().length);
    if (sources.length) loadPage();
  }

  /* 换排序：不清池、不重发请求，只重排 */
  function changeSort(mode) {
    if (sortMode === mode) return;
    sortMode = mode;
    paintSort();
    writePref();
    page = 1;
    render();
    renderPager(sortedPool().length);
    setStatus(descText() + ' · 第 1 页 · 已载入 ' + sortedPool().length + ' 部');
    if (sortedPool().length < PAGE_SIZE && !loading) loadPage();
    schedulePrefetch();
  }

  function gotoPage(n) {
    if (loading || n < 1) return;
    if (!exhausted && pool.length < n * PAGE_SIZE && n > page) {
      page = n;
      loadPage();
      return;
    }
    page = n;
    render();
    renderPager(sortedPool().length);
    setStatus(descText() + ' · 第 ' + page + ' 页 · 已载入 ' + sortedPool().length + ' 部');
    if (gridEl) {
      var box = gridEl.getBoundingClientRect();
      if (box.top < 0) gridEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    schedulePrefetch();
  }

  function schedulePrefetch() {
    if (exhausted || prefetching || !sources.length) return;
    var target = (page + 1) * PAGE_SIZE;
    if (pool.length >= target) return;
    prefetching = true;
    var my = token;
    var run = function () {
      roundsUsed = 0;
      topUp(target, my, null).then(function () {
        prefetching = false;
        if (my === token) {
          saveCache();
          if (!loading) renderPager(sortedPool().length);
        }
      });
    };
    if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 2500 });
    else setTimeout(run, 900);
  }

  function descText() {
    var bits = [LABEL[theme]];
    if (subName) bits.push(subName);
    bits.push(sortMode === 'score' ? '评分' : sortMode === 'name' ? '名称' : '最新');
    return bits.join(' · ');
  }

  /* ---------------- 样式 ---------------- */
  function injectStyle() {
    if (document.getElementById('ltv-lib-style')) return;
    var css = [
      'section[aria-label="影视榜单推荐"]{display:none !important;}',
      '.ltv-lib{margin:0 0 28px;}',
      '.ltv-lib-row{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;align-items:center;}',
      '.ltv-lib-row:last-of-type{margin-bottom:14px;}',
      '.ltv-lib-lab{font-size:12px;color:rgb(var(--c-faint));margin-right:2px;}',
      '.ltv-lib-chip{display:inline-flex;align-items:center;gap:5px;cursor:pointer;border:1px solid rgb(var(--c-line));',
      ' border-radius:9999px;padding:6px 13px;font-size:13px;line-height:1.15;font-weight:500;color:rgb(var(--c-muted));',
      ' background:rgb(var(--c-chip));transition:background-color .15s,color .15s;user-select:none;-webkit-tap-highlight-color:transparent;}',
      '.ltv-lib-chip:hover{background:rgb(var(--c-hover));color:rgb(var(--c-content));}',
      '.ltv-lib-chip.is-on{background:rgb(var(--c-accent));border-color:rgb(var(--c-accent));color:rgb(var(--c-on-accent));}',
      '.ltv-lib-chip.is-sm{padding:4px 11px;font-size:12px;}',
      '.ltv-lib-status{margin-left:auto;font-size:12px;color:rgb(var(--c-faint));}',
      '.ltv-lib-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;min-height:120px;}',
      '@media(min-width:640px){.ltv-lib-grid{grid-template-columns:repeat(4,minmax(0,1fr));}}',
      '@media(min-width:768px){.ltv-lib-grid{grid-template-columns:repeat(6,minmax(0,1fr));}}',
      '@media(min-width:1024px){.ltv-lib-grid{grid-template-columns:repeat(8,minmax(0,1fr));}}',
      '.ltv-lib-card{display:flex;flex-direction:column;text-align:left;background:none;border:0;padding:0;cursor:pointer;',
      ' min-width:0;color:inherit;font:inherit;-webkit-tap-highlight-color:transparent;}',
      '.ltv-lib-poster{position:relative;width:100%;aspect-ratio:2/3;border-radius:10px;overflow:hidden;background:rgb(var(--c-chip));}',
      '.ltv-lib-poster img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .25s;}',
      '.ltv-lib-card:hover .ltv-lib-poster img{transform:scale(1.04);}',
      '.ltv-lib-ph{width:100%;height:100%;display:flex;align-items:center;justify-content:center;',
      ' font-size:22px;font-weight:600;color:rgb(var(--c-faint));}',
      '.ltv-lib-badge{position:absolute;top:6px;left:6px;border-radius:9999px;padding:1px 6px;font-size:11px;',
      ' background:rgba(0,0,0,.62);color:#fff;}',
      '.ltv-lib-score{position:absolute;bottom:6px;right:6px;border-radius:6px;padding:1px 6px;font-size:11px;',
      ' background:rgba(0,0,0,.62);color:#ffd25a;}',
      '.ltv-lib-name{margin-top:7px;font-size:13px;line-height:1.35;color:rgb(var(--c-content));',
      ' display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}',
      '.ltv-lib-meta{margin-top:3px;font-size:11px;color:rgb(var(--c-faint));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.ltv-lib-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:18px;flex-wrap:wrap;}',
      '.ltv-lib-pageinfo{font-size:12px;color:rgb(var(--c-faint));min-width:120px;text-align:center;}',
      '.ltv-lib-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border-radius:8px;',
      ' border:1px solid rgb(var(--c-line));background:rgb(var(--c-surface-raised));color:rgb(var(--c-content));',
      ' padding:7px 14px;font-size:13px;cursor:pointer;transition:background-color .15s;}',
      '.ltv-lib-btn:hover{background:rgb(var(--c-hover));}',
      '.ltv-lib-btn[disabled]{opacity:.5;cursor:default;}',
      '.ltv-sheet{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;padding:16px;',
      ' background:rgba(0,0,0,.55);}',
      '.ltv-sheet-panel{width:100%;max-width:520px;max-height:86vh;overflow:auto;border-radius:14px;',
      ' background:rgb(var(--c-surface));border:1px solid rgb(var(--c-line));box-shadow:0 20px 60px rgba(0,0,0,.35);}',
      '.ltv-sheet-head{display:flex;gap:12px;padding:14px;}',
      '.ltv-sheet-poster{width:96px;flex:0 0 96px;aspect-ratio:2/3;border-radius:10px;overflow:hidden;background:rgb(var(--c-chip));}',
      '.ltv-sheet-poster img{width:100%;height:100%;object-fit:cover;}',
      '.ltv-sheet-title{font-size:15px;font-weight:600;color:rgb(var(--c-content));line-height:1.3;}',
      '.ltv-sheet-tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;}',
      '.ltv-sheet-tag{border-radius:9999px;padding:1px 7px;font-size:11px;background:rgb(var(--c-chip));color:rgb(var(--c-muted));}',
      '.ltv-sheet-body{padding:0 14px 14px;}',
      '.ltv-sheet-hint{font-size:12px;color:rgb(var(--c-faint));margin:2px 0 8px;}',
      '.ltv-sheet-src{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;',
      ' border:1px solid rgb(var(--c-line));border-radius:10px;margin-bottom:8px;}',
      '.ltv-sheet-src b{font-size:13px;font-weight:500;color:rgb(var(--c-content));}',
      '.ltv-sheet-play{border:0;border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer;',
      ' background:rgb(var(--c-accent));color:rgb(var(--c-on-accent));}',
      '.ltv-sheet-close{display:block;width:100%;margin:2px 0 4px;border:0;background:none;cursor:pointer;',
      ' padding:10px;font-size:13px;color:rgb(var(--c-faint));}'
    ].join('');
    var st = document.createElement('style');
    st.id = 'ltv-lib-style';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ---------------- DOM ---------------- */
  function chip(text, cls, onClick, key, val) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'ltv-lib-chip' + (cls ? ' ' + cls : '');
    b.textContent = text;
    if (key) b.setAttribute(key, val);
    b.addEventListener('click', onClick);
    return b;
  }

  function buildSection() {
    var sec = document.createElement('section');
    sec.className = 'ltv-lib';
    sec.setAttribute('aria-label', '片库分类浏览');

    var themeRow = document.createElement('div');
    themeRow.className = 'ltv-lib-row';
    themeRow.setAttribute('data-row', 'theme');
    THEMES.forEach(function (t) {
      themeRow.appendChild(chip(t[1], '', function () {
        if (theme === t[0]) return;
        theme = t[0];
        subName = '';
        resetClasses();
        paintThemes();
        switchFilter();
        ensureClasses();
      }, 'data-theme', t[0]));
    });
    statusEl = document.createElement('span');
    statusEl.className = 'ltv-lib-status';
    themeRow.appendChild(statusEl);

    subRowEl = document.createElement('div');
    subRowEl.className = 'ltv-lib-row';
    subRowEl.setAttribute('data-row', 'sub');
    subRowEl.style.display = 'none';

    sortRowEl = document.createElement('div');
    sortRowEl.className = 'ltv-lib-row';
    sortRowEl.setAttribute('data-row', 'sort');
    var lab = document.createElement('span');
    lab.className = 'ltv-lib-lab';
    lab.textContent = '排序';
    sortRowEl.appendChild(lab);
    SORTS.forEach(function (s) {
      sortRowEl.appendChild(chip(s[1], 'is-sm', function () {
        changeSort(s[0]);
      }, 'data-sort', s[0]));
    });

    gridEl = document.createElement('div');
    gridEl.className = 'ltv-lib-grid';

    pagerEl = document.createElement('div');
    pagerEl.className = 'ltv-lib-pager';
    prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'ltv-lib-btn';
    prevBtn.textContent = '上一页';
    prevBtn.addEventListener('click', function () { gotoPage(page - 1); });
    pageInfoEl = document.createElement('span');
    pageInfoEl.className = 'ltv-lib-pageinfo';
    pageInfoEl.textContent = '第 1 页';
    nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'ltv-lib-btn';
    nextBtn.textContent = '下一页';
    nextBtn.addEventListener('click', function () { gotoPage(page + 1); });
    pagerEl.appendChild(prevBtn);
    pagerEl.appendChild(pageInfoEl);
    pagerEl.appendChild(nextBtn);

    sec.appendChild(themeRow);
    sec.appendChild(subRowEl);
    sec.appendChild(sortRowEl);
    sec.appendChild(gridEl);
    sec.appendChild(pagerEl);
    return sec;
  }

  function resetClasses() {
    subcats = [];
    classPromise = null;
    if (subRowEl) {
      subRowEl.textContent = '';
      subRowEl.style.display = 'none';
    }
  }

  function paintThemes() {
    if (!sectionEl) return;
    var row = sectionEl.querySelector('[data-row="theme"]');
    if (!row) return;
    var btns = row.querySelectorAll('.ltv-lib-chip');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-theme') === theme;
      btns[i].classList.toggle('is-on', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function paintSort() {
    if (!sectionEl) return;
    var row = sectionEl.querySelector('[data-row="sort"]');
    if (!row) return;
    var btns = row.querySelectorAll('.ltv-lib-chip');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-sort') === sortMode;
      btns[i].classList.toggle('is-on', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function paintSub() {
    if (!subRowEl) return;
    subRowEl.textContent = '';
    if (!subcats.length) {
      subRowEl.style.display = 'none';
      return;
    }
    subRowEl.style.display = 'flex';
    var lab = document.createElement('span');
    lab.className = 'ltv-lib-lab';
    lab.textContent = '分类';
    subRowEl.appendChild(lab);
    var all = chip('全部', 'is-sm', function () {
      if (!subName) return;
      subName = '';
      paintSub();
      switchFilter();
    }, 'data-sub', '');
    if (!subName) all.classList.add('is-on');
    subRowEl.appendChild(all);
    subcats.forEach(function (sc) {
      var b = chip(sc.name, 'is-sm', function () {
        if (subName === sc.name) return;
        subName = sc.name;
        paintSub();
        switchFilter();
      }, 'data-sub', sc.name);
      if (subName === sc.name) b.classList.add('is-on');
      subRowEl.appendChild(b);
    });
  }

  function renderPager(total) {
    if (!pagerEl) return;
    var totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    pageInfoEl.textContent = '第 ' + page + ' / ' + totalPages + ' 页';
    prevBtn.disabled = page <= 1 || loading;
    var canNext = page * PAGE_SIZE < total || !exhausted;
    nextBtn.disabled = !canNext || loading;
  }

  function setBusy(busy) {
    if (!pagerEl) return;
    if (busy) {
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      nextBtn.textContent = '加载中…';
    } else {
      nextBtn.textContent = '下一页';
    }
  }

  function setStatus(txt) {
    if (statusEl) statusEl.textContent = txt || '';
  }

  function imgSrc(url) {
    // 海报统一走本站代理：校园网直连图床多半不通，代理层会走云端代取 + 磁盘缓存
    return url ? "/api/proxy?url=" + encodeURIComponent(url) : "";
  }

  function posterNode(item) {
    var box = document.createElement('div');
    box.className = 'ltv-lib-poster';
    if (item.pic) {
      var img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = item.name;
      img.src = imgSrc(item.pic);
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
        var ph = document.createElement('div');
        ph.className = 'ltv-lib-ph';
        ph.textContent = String(item.name || '?').slice(0, 1);
        box.appendChild(ph);
      });
      box.appendChild(img);
    } else {
      var ph2 = document.createElement('div');
      ph2.className = 'ltv-lib-ph';
      ph2.textContent = String(item.name || '?').slice(0, 1);
      box.appendChild(ph2);
    }
    if (item.sources.length > 1) {
      var badge = document.createElement('span');
      badge.className = 'ltv-lib-badge';
      badge.textContent = item.sources.length + ' 源';
      box.appendChild(badge);
    }
    if (item.score > 0) {
      var sc = document.createElement('span');
      sc.className = 'ltv-lib-score';
      sc.textContent = item.score.toFixed(1);
      box.appendChild(sc);
    }
    return box;
  }

  function render() {
    if (!gridEl) return;
    var cur = currentSlice();
    gridEl.textContent = '';
    var frag = document.createDocumentFragment();
    cur.slice.forEach(function (item) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'ltv-lib-card';
      card.appendChild(posterNode(item));
      var nm = document.createElement('div');
      nm.className = 'ltv-lib-name';
      nm.textContent = item.name;
      card.appendChild(nm);
      var meta = document.createElement('div');
      meta.className = 'ltv-lib-meta';
      var bits = [];
      if (item.typeName) bits.push(item.typeName);
      if (item.year) bits.push(item.year);
      if (item.remarks) bits.push(item.remarks);
      meta.textContent = bits.join(' · ');
      card.appendChild(meta);
      card.addEventListener('click', function () { openSheet(item); });
      frag.appendChild(card);
    });
    gridEl.appendChild(frag);
    if (!cur.slice.length && !loading) {
      var empty = document.createElement('p');
      empty.className = 'ltv-lib-pageinfo';
      empty.style.gridColumn = '1 / -1';
      empty.textContent = '当前条件下没有内容，换个分类试试';
      gridEl.appendChild(empty);
    }
  }

  /* ---------------- 聚合播放面板 ---------------- */
  function openSheet(item) {
    closeSheet();
    var wrap = document.createElement('div');
    wrap.className = 'ltv-sheet';
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap) closeSheet();
    });

    var panel = document.createElement('div');
    panel.className = 'ltv-sheet-panel';

    var head = document.createElement('div');
    head.className = 'ltv-sheet-head';
    var po = document.createElement('div');
    po.className = 'ltv-sheet-poster';
    if (item.pic) {
      var im = document.createElement('img');
      im.src = imgSrc(item.pic);
      im.alt = item.name;
      po.appendChild(im);
    } else {
      var ph = document.createElement('div');
      ph.className = 'ltv-lib-ph';
      ph.textContent = String(item.name || '?').slice(0, 1);
      po.appendChild(ph);
    }
    var info = document.createElement('div');
    info.style.minWidth = '0';
    var t = document.createElement('div');
    t.className = 'ltv-sheet-title';
    t.textContent = item.name;
    var tags = document.createElement('div');
    tags.className = 'ltv-sheet-tags';
    var bits = [item.typeName, item.year, item.area, item.remarks];
    if (item.score > 0) bits.push('评分 ' + item.score.toFixed(1));
    bits.forEach(function (v) {
      if (!v) return;
      var s = document.createElement('span');
      s.className = 'ltv-sheet-tag';
      s.textContent = v;
      tags.appendChild(s);
    });
    info.appendChild(t);
    info.appendChild(tags);
    head.appendChild(po);
    head.appendChild(info);

    var body = document.createElement('div');
    body.className = 'ltv-sheet-body';
    var hint = document.createElement('p');
    hint.className = 'ltv-sheet-hint';
    hint.textContent = '可用来源（点播放进入播放页，可再选集/切源）';
    body.appendChild(hint);

    item.sources.forEach(function (s) {
      var row = document.createElement('div');
      row.className = 'ltv-sheet-src';
      var nm = document.createElement('b');
      nm.textContent = s.name;
      var go = document.createElement('button');
      go.type = 'button';
      go.className = 'ltv-sheet-play';
      go.textContent = '播放';
      go.addEventListener('click', function () {
        var q = 'source=' + encodeURIComponent(s.key) +
          '&id=' + encodeURIComponent(s.vodId) +
          '&title=' + encodeURIComponent(item.name);
        location.href = '/watch?' + q;
      });
      row.appendChild(nm);
      row.appendChild(go);
      body.appendChild(row);
    });

    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'ltv-sheet-close';
    close.textContent = '关闭';
    close.addEventListener('click', closeSheet);

    panel.appendChild(head);
    panel.appendChild(body);
    panel.appendChild(close);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
    overlayEl = wrap;
    var prev = document.body.style.overflow;
    wrap.setAttribute('data-prev-overflow', prev || '');
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey, true);
  }

  function onKey(e) {
    if (e.key === 'Escape') { closeSheet(); e.stopPropagation(); }
  }

  function closeSheet() {
    if (!overlayEl) return;
    var prev = overlayEl.getAttribute('data-prev-overflow') || '';
    document.body.style.overflow = prev;
    if (overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl);
    overlayEl = null;
    document.removeEventListener('keydown', onKey, true);
  }

  /* ---------------- 挂载与启动 ---------------- */
  function findAnchor() {
    return document.querySelector('section[aria-label="影视榜单推荐"]') ||
      document.querySelector('section[aria-label="新番放送推荐"]');
  }

  function ensureSection() {
    var anchor = findAnchor();
    if (!anchor || !anchor.parentNode) {
      if (sectionEl && sectionEl.parentNode) sectionEl.parentNode.removeChild(sectionEl);
      sectionEl = null; gridEl = null; statusEl = null; subRowEl = null; sortRowEl = null; pagerEl = null;
      return false;
    }
    if (!sectionEl) {
      sectionEl = buildSection();
      paintThemes();
      paintSort();
    }
    if (sectionEl.parentNode !== anchor.parentNode || sectionEl.nextElementSibling !== anchor) {
      anchor.parentNode.insertBefore(sectionEl, anchor);
    }
    return true;
  }

  function bootLoad() {
    var my = token;
    setStatus('正在读取点播源…');
    fetchStatus().then(function (status) {
      if (my !== token) return;
      sources = buildSources(status);
      if (!sources.length) {
        setStatus('还没有启用任何点播源。到「设置 → 点播源」勾选几个源后再回来。');
        return;
      }
      loadPage();      // 首屏立刻开拉，不等分类表
      ensureClasses(); // 分类表后台并行加载，好了再出现「分类」行
    });
  }

  var started = false;
  function startOnce() {
    if (started) return;
    if (!ensureSection()) return;
    started = true;
    var pref = readPref();
    if (pref && pref.theme && LABEL[pref.theme]) theme = pref.theme;
    if (pref && pref.sort && /^(time|score|name)$/.test(pref.sort)) sortMode = pref.sort;
    paintThemes();
    paintSort();
    bootLoad();
  }

  function boot() {
    injectStyle();
    try {
      startOnce();
    } catch (e) {
      reportError('startOnce', e);
    }
    setTimeout(function () { try { debugPanel(); } catch (e) {} }, 3000);
    setTimeout(function () { try { selfTest(); } catch (e) {} }, 3400);
    var scheduled = false;
    var mo = new MutationObserver(function (records) {
      if (overlayEl) {
        var inside = false;
        for (var i = 0; i < records.length; i++) {
          var tg = records[i].target;
          if (tg === overlayEl || (tg.nodeType === 1 && overlayEl.contains(tg))) { inside = true; break; }
        }
        if (inside) return;
      }
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        try {
          var ok = ensureSection();
          if (ok && !started) { started = true; paintThemes(); paintSort(); bootLoad(); }
          if (!ok && started) { started = false; }
        } catch (e2) {
          reportError('refresh', e2);
        }
      });
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  function reportError(where, e) {
    try {
      var d = document.createElement('div');
      d.setAttribute('data-ltv-lib-error', '1');
      d.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;padding:6px 10px;border-radius:8px;' +
        'background:#dc2626;color:#fff;font-size:12px;max-width:80vw;white-space:pre-wrap;';
      d.textContent = '片库脚本错误[' + where + ']：' + (e && e.message ? e.message : String(e));
      document.body.appendChild(d);
    } catch (e2) {}
  }

  function debugPanel() {
    if (location.search.indexOf('ltvdebug') < 0 && location.hash.indexOf('ltvdebug') < 0) return;
    var lines = [];
    lines.push('theme=' + theme + ' sub=' + (subName || '全部') + ' sort=' + sortMode +
      ' page=' + page + ' pool=' + pool.length + ' sources=' + sources.length +
      ' subcats=' + subcats.length + ' loading=' + loading + ' exhausted=' + exhausted);
    lines.push('缓存=' + cacheId() + ' 命中=' + (!!loadCache()));
    lines.push('--- 日志（最近 8 条）---');
    log.slice(-8).forEach(function (l) { lines.push('  ' + l); });
    var d = document.createElement('pre');
    d.setAttribute('data-ltv-lib-debug', '1');
    d.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:9999;max-width:94vw;max-height:42vh;overflow:auto;' +
      'background:#111;color:#0f0;font-size:11px;padding:8px;border-radius:8px;white-space:pre-wrap;opacity:.94;';
    d.textContent = lines.join('\n');
    document.body.appendChild(d);
  }

  function selfTest() {
    if (location.search.indexOf('ltvselftest') < 0) return;
    var out = [];
    var t0 = Date.now();
    function paint() {
      var d = document.getElementById('ltv-selftest');
      if (!d) {
        d = document.createElement('pre');
        d.id = 'ltv-selftest';
        d.style.cssText = 'position:fixed;left:6px;top:6px;z-index:99999;background:#000;color:#0f0;' +
          'font-size:11px;padding:6px;max-width:95vw;border-radius:6px;white-space:pre-wrap;';
        document.body.appendChild(d);
      }
      d.textContent = out.join('\n');
    }
    function stamp(tag) {
      var n = gridEl ? gridEl.children.length : 0;
      var first = gridEl && gridEl.children[0] ? (gridEl.children[0].textContent || '').slice(0, 14) : '';
      out.push('+' + Math.round((Date.now() - t0) / 100) / 10 + 's ' + tag +
        ' | sub=' + (subName || '全部') + ' sort=' + sortMode + ' page=' + page +
        ' pool=' + pool.length + ' cards=' + n + ' 首条=' + first);
      paint();
    }
    stamp('init');
    setTimeout(function () {
      var target = document.querySelector('[data-sub="动作片"]');
      if (target) { target.click(); stamp('click 动作片'); } else { out.push('分类按钮未就绪'); paint(); }
    }, 6000);
    setTimeout(function () { stamp('after 动作片'); }, 13000);
    setTimeout(function () {
      var b = document.querySelector('[data-sort="score"]');
      if (b) { b.click(); stamp('click 评分'); }
    }, 14000);
    setTimeout(function () { stamp('after 评分'); }, 20000);
    function tryNext(n) {
      if (!nextBtn) return;
      if (nextBtn.disabled && n > 0) { setTimeout(function () { tryNext(n - 1); }, 1200); return; }
      if (nextBtn.disabled) { out.push('下一页仍 disabled'); paint(); return; }
      nextBtn.click();
      stamp('click 下一页');
      setTimeout(function () { stamp('after next'); }, 5000);
    }
    setTimeout(function () { tryNext(6); }, 21000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
