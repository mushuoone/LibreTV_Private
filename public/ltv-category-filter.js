/*!
 * LibreTV 主题筛选增强（电影 / 电视剧 / 动漫 / 纪录片）
 * 说明：在结果区注入一条分类筛选条，按卡片上的「类型」标签归类并用 CSS 隐藏不匹配的卡片。
 * 该脚本为独立注入层，不修改应用源码；应用重渲染时会自动重新归类。
 */
(function () {
  'use strict';

  if (window.__LTV_CAT_FILTER__) return;
  window.__LTV_CAT_FILTER__ = true;

  var active = 'all';
  var lastKeyword = '';
  var CHIPS = [
    ['all', '全部'],
    ['movie', '电影'],
    ['tv', '电视剧'],
    ['anime', '动漫'],
    ['doc', '纪录片'],
    ['other', '其他']
  ];
  var VALID = { all: 1, movie: 1, tv: 1, anime: 1, doc: 1, other: 1 };

  var bar = null;
  var emptyHint = null;
  var chipEls = {};
  var counts = { all: 0, movie: 0, tv: 0, anime: 0, doc: 0, other: 0 };
  var scheduled = false;

  /* ---------- 分类规则 ---------- */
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

  /* ---------- 样式 ---------- */
  function injectStyle() {
    if (document.getElementById('ltv-cat-filter-style')) return;
    var css = [
      '.ltv-catbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 12px;}',
      '.ltv-catbar .ltv-chip{display:inline-flex;align-items:center;gap:5px;cursor:pointer;',
      '  border:1px solid rgb(var(--c-line));border-radius:9999px;padding:6px 12px;',
      '  font-size:13px;line-height:1.15;font-weight:500;color:rgb(var(--c-muted));',
      '  background:rgb(var(--c-chip));transition:background-color .15s,color .15s,border-color .15s;',
      '  -webkit-tap-highlight-color:transparent;user-select:none;}',
      '.ltv-catbar .ltv-chip:hover{background:rgb(var(--c-hover));color:rgb(var(--c-content));}',
      '.ltv-catbar .ltv-chip.is-on{background:rgb(var(--c-accent));border-color:rgb(var(--c-accent));',
      '  color:rgb(var(--c-on-accent));}',
      '.ltv-catbar .ltv-chip .ltv-n{font-size:11px;opacity:.8;font-variant-numeric:tabular-nums;}',
      '.ltv-catbar .ltv-chip.is-on .ltv-n{opacity:.9;}',
      '.ltv-cat-empty{margin:18px 0 0;padding:22px 0;text-align:center;font-size:13px;',
      '  color:rgb(var(--c-faint));}'
    ].join('');
    ['movie', 'tv', 'anime', 'doc', 'other'].forEach(function (k) {
      css += 'body[data-ltv-cat="' + k + '"] section[aria-label="搜索结果"] [data-ltv-kind]:not([data-ltv-kind="' + k + '"]){display:none !important;}';
    });
    var style = document.createElement('style');
    style.id = 'ltv-cat-filter-style';
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ---------- 取卡片上的「类型」文字 ---------- */
  function typeNameOf(card) {
    var row = card.querySelector('.flex-wrap');
    if (!row) return '';
    var spans = row.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      var cls = sp.className || '';
      if (String(cls).indexOf('tag') === -1) continue;
      if (String(cls).indexOf('font-medium') !== -1) continue;
      var txt = (sp.textContent || '').trim();
      if (!txt) continue;
      if (/^\d{4}$/.test(txt)) continue;
      if (txt === '(18+)' || txt === '18+') continue;
      return txt;
    }
    return '';
  }

  function resultSection() {
    return document.querySelector('section[aria-label="搜索结果"]');
  }

  function resultGrids() {
    var out = [];
    var sec = resultSection();
    if (!sec) return out;
    var grids = sec.querySelectorAll('div.grid');
    for (var i = 0; i < grids.length; i++) {
      var g = grids[i];
      var cls = g.className || '';
      if (String(cls).indexOf('items-start') === -1) continue;
      if (!g.querySelector('h3')) continue;
      out.push(g);
    }
    return out;
  }

  /* ---------- 归类统计 ---------- */
  function scan() {
    var n = { all: 0, movie: 0, tv: 0, anime: 0, doc: 0, other: 0 };
    var grids = resultGrids();
    for (var i = 0; i < grids.length; i++) {
      var kids = grids[i].children;
      for (var j = 0; j < kids.length; j++) {
        var card = kids[j];
        if (card.nodeType !== 1) continue;
        var kind = classify(typeNameOf(card));
        if (card.getAttribute('data-ltv-kind') !== kind) card.setAttribute('data-ltv-kind', kind);
        n.all++;
        n[kind]++;
      }
    }
    counts = n;
  }

  /* ---------- 筛选条 ---------- */
  function buildBar() {
    injectStyle();
    var el = document.createElement('div');
    el.className = 'ltv-catbar';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', '按题材筛选结果');
    el.title = '统计基于当前已加载的结果，可点「加载更多」后继续分类';

    for (var i = 0; i < CHIPS.length; i++) {
      var key = CHIPS[i][0];
      var label = CHIPS[i][1];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ltv-chip';
      btn.setAttribute('data-k', key);
      btn.innerHTML = '<span class="ltv-t">' + label + '</span><span class="ltv-n">0</span>';
      btn.addEventListener('click', onChipClick);
      chipEls[key] = btn;
      el.appendChild(btn);
    }
    return el;
  }

  function onChipClick(e) {
    var k = e.currentTarget.getAttribute('data-k');
    active = VALID[k] ? k : 'all';
    apply();
  }

  function paintBar() {
    if (!bar) return;
    for (var i = 0; i < CHIPS.length; i++) {
      var key = CHIPS[i][0];
      var btn = chipEls[key];
      if (!btn) continue;
      var on = key === active;
      if (btn.classList.contains('is-on') !== on) btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      var num = btn.querySelector('.ltv-n');
      var txt = String(counts[key] || 0);
      if (num && num.textContent !== txt) num.textContent = txt;
      var hide = counts[key] === 0 && key !== 'all';
      var opacity = hide ? '0.45' : '';
      if (btn.style.opacity !== opacity) btn.style.opacity = opacity;
    }
  }

  function ensureBar() {
    var sec = document.querySelector('section[aria-label="搜索结果"]');
    if (!sec) {
      if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
      bar = null;
      if (emptyHint && emptyHint.parentNode) emptyHint.parentNode.removeChild(emptyHint);
      emptyHint = null;
      return false;
    }
    if (bar && bar.isConnected && sec.contains(bar)) return true;
    if (!bar || !bar.isConnected) bar = bar && !bar.parentNode ? bar : buildBar();
    var anchor = sec.firstElementChild;
    if (anchor && anchor.parentNode === sec) {
      sec.insertBefore(bar, anchor.nextSibling);
    } else {
      sec.appendChild(bar);
    }
    return true;
  }

  function apply() {
    if (active === 'all') document.body.removeAttribute('data-ltv-cat');
    else document.body.setAttribute('data-ltv-cat', active);
    paintBar();
    updateEmptyHint();
  }

  function visibleCount() {
    var total = 0;
    var grids = resultGrids();
    for (var i = 0; i < grids.length; i++) {
      var kids = grids[i].children;
      for (var j = 0; j < kids.length; j++) {
        var card = kids[j];
        if (card.nodeType !== 1) continue;
        if (card.getAttribute('data-ltv-kind') === active) total++;
      }
    }
    return total;
  }

  function updateEmptyHint() {
    var sec = document.querySelector('section[aria-label="搜索结果"]');
    if (!sec || active === 'all') {
      if (emptyHint && emptyHint.parentNode) emptyHint.parentNode.removeChild(emptyHint);
      emptyHint = null;
      return;
    }
    if (visibleCount() > 0) {
      if (emptyHint && emptyHint.parentNode) emptyHint.parentNode.removeChild(emptyHint);
      emptyHint = null;
      return;
    }
    if (emptyHint && emptyHint.isConnected) return;
    var div = document.createElement('div');
    div.className = 'ltv-cat-empty';
    var label = '该分类';
    for (var i = 0; i < CHIPS.length; i++) if (CHIPS[i][0] === active) label = CHIPS[i][1];
    div.textContent = '当前已加载的结果里没有「' + label + '」，可先切回「全部」或点「加载更多」。';
    emptyHint = div;
    var grids = resultGrids();
    if (grids.length) grids[0].parentNode.insertBefore(div, grids[0].nextSibling);
    else sec.appendChild(div);
  }

  /* ---------- 刷新循环 ---------- */
  function keywordOf() {
    var sec = resultSection();
    if (!sec) return '';
    var h2 = sec.querySelector('h2');
    if (!h2) return '';
    var m = /[“"]([^”"]+)[”"]/.exec(h2.textContent || '');
    return m ? m[1].trim() : '';
  }

  function refresh() {
    if (!ensureBar()) { apply(); return; }
    // 换了关键词就回到「全部」，避免上一次的题材筛选把新结果过滤成空
    var kw = keywordOf();
    if (kw && kw !== lastKeyword) {
      lastKeyword = kw;
      active = 'all';
    }
    scan();
    apply();
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(function () {
      scheduled = false;
      refresh();
    });
  }

  function insideBar(node) {
    if (!bar) return false;
    if (node === bar) return true;
    if (node.nodeType === 1) return bar.contains(node);
    if (node.nodeType === 3 && node.parentNode) return bar.contains(node.parentNode);
    return false;
  }

  function start() {
    try {
      injectStyle();
    } catch (e) {}
    // 先起观察器，再刷新：避免首次刷新异常导致筛选条彻底不出现
    try {
      var mo = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          if (!insideBar(records[i].target)) { schedule(); return; }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
    window.addEventListener('resize', schedule, { passive: true });
    try {
      refresh();
    } catch (err) {
      try {
        var tip = document.createElement('div');
        tip.setAttribute('data-ltv-cat-error', '1');
        tip.textContent = '题材筛选加载异常：' + (err && err.message ? err.message : err);
        tip.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;padding:6px 10px;border-radius:8px;' +
          'background:#dc2626;color:#fff;font-size:12px;max-width:80vw;';
        document.body.appendChild(tip);
      } catch (e2) {}
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
