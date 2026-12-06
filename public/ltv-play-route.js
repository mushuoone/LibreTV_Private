/**
 * 播放链路接管（P2）
 *
 * 上游播放器默认「直连源站」，只有失败重试才切到 /api/proxy，
 * 于是网关的短链、列表缓存、分片磁盘缓存与预取全都用不上。
 * 这里在浏览器侧把 m3u8 请求统一改写到同源 /api/proxy，让网关接管：
 *   直链 m3u8 → /api/proxy?url=… → 网关改写分片为 /api/seg?k=…（短链 + 缓存 + 预取）
 *
 * 只处理 .m3u8，其余请求（分片、图片、接口）不动；/api/ 与直播链路一律跳过。
 */
(function () {
  if (window.__ltvPlayRoute) return;
  window.__ltvPlayRoute = true;

  var PROXY = '/api/proxy?url=';
  var M3U8 = /m3u8/i;

  function isLocal(u) {
    return u.indexOf('/api/proxy') === 0 ||
      u.indexOf('/api/seg') === 0 ||
      u.indexOf('/api/live') === 0;
  }

  function toProxy(u) {
    try {
      var abs = new URL(u, document.baseURI);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
      if (abs.origin === location.origin) return null;   // 本站资源不需要再代理
      return PROXY + encodeURIComponent(abs.href);
    } catch (e) {
      return null;
    }
  }

  function route(url) {
    var s = String(url);
    if (!M3U8.test(s) || isLocal(s)) return null;
    return toProxy(s);
  }

  // 1) XHR（hls.js 默认 loader）
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      var p = route(url);
      if (p) {
        var args = Array.prototype.slice.call(arguments);
        args[1] = p;
        return open.apply(this, args);
      }
    } catch (e) {}
    return open.apply(this, arguments);
  };

  // 2) fetch
  if (window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url);
        var p = u ? route(u) : null;
        if (p) input = typeof input === 'string' ? p : new Request(p, input);
      } catch (e) {}
      return origFetch.call(this, input, init);
    };
  }

  // 3) 原生 HLS（Safari 的 video.src / setAttribute）
  try {
    var desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (desc && desc.set) {
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (v) {
          try {
            var p = route(v);
            if (p) v = p;
          } catch (e) {}
          return desc.set.call(this, v);
        }
      });
    }
    var setAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (name === 'src' && this && this.tagName === 'VIDEO' && typeof value === 'string') {
          var p = route(value);
          if (p) value = p;
        }
      } catch (e) {}
      return setAttr.call(this, name, value);
    };
  } catch (e) {}
})();
