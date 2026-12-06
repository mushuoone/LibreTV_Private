/**
 * LibreTV 轻量网关（P1）
 *
 * 职责：
 *  1) 对外监听 publicPort，其余流量原样透传给内部的 Next（internalPort）
 *  2) 播放列表（m3u8）改写：把 /api/proxy?url=<超长编码> 换成 /api/seg?k=<短哈希>
 *     —— 原写法把一个 45 字节的分片地址膨胀成 130+ 字节，1603 个分片的列表被撑到 234 KB
 *  3) 播放列表缓存 60 s + gzip；分片磁盘 LRU 缓存（默认 2 GB）
 *
 * 安全边界：/api/seg 只接受本进程登记过的 URL（哈希→URL 映射），不能当任意代理用。
 */
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const INTERNAL_PORT = parseInt(process.env.INTERNAL_PORT, 10) || 3111;
const SEG_MAX_BYTES = (parseInt(process.env.SEG_CACHE_MB, 10) || 2048) * 1024 * 1024;
const SEG_TTL = 6 * 3600 * 1000;
const PL_TTL = 60 * 1000;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;

const CACHE_DIR = path.join(__dirname, '.seg-cache');

const agentHttp = new http.Agent({ keepAlive: true, maxSockets: 12 });
const agentHttps = new https.Agent({ keepAlive: true, maxSockets: 12 });

const segMap = new Map();      // k -> { url, t }
const plCache = new Map();     // url -> { body, ct, t }
const stats = { hit: 0, miss: 0, segBytes: 0, plSaved: 0 };

let cacheBytes = 0;
const cacheIndex = new Map();  // file -> { size, mtime }

/* ---------------- 磁盘缓存 ---------------- */
function ensureCacheDir() {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) { return false; }
  try {
    const files = fs.readdirSync(CACHE_DIR);
    let total = 0;
    for (const f of files) {
      try {
        const st = fs.statSync(path.join(CACHE_DIR, f));
        total += st.size;
        cacheIndex.set(f, { size: st.size, mtime: st.mtimeMs });
      } catch (e) {}
    }
    cacheBytes = total;
    evictIfNeeded();
  } catch (e) {}
  return true;
}

function evictIfNeeded() {
  if (cacheBytes <= SEG_MAX_BYTES) return;
  const list = Array.from(cacheIndex.entries()).sort((a, b) => a[1].mtime - b[1].mtime);
  for (const [name, info] of list) {
    if (cacheBytes <= SEG_MAX_BYTES) break;
    try {
      fs.unlinkSync(path.join(CACHE_DIR, name));
      cacheBytes -= info.size;
      cacheIndex.delete(name);
    } catch (e) {}
  }
}

function touch(file) {
  try { fs.utimesSync(path.join(CACHE_DIR, file), new Date(), new Date()); } catch (e) {}
}

function segFileName(url) {
  return crypto.createHash('sha1').update(url).digest('hex');
}

/* ---------------- 上游请求 ---------------- */
function requestUpstream(url, headers, onResponse, onError, redirects, noReferer) {
  let u;
  try { u = new URL(url); } catch (e) { return onError(e); }
  const mod = u.protocol === 'https:' ? https : http;
  const lib = u.protocol === 'https:' ? agentHttps : agentHttp;
  const base = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    'Accept': '*/*'
  };
  if (!noReferer) base['Referer'] = u.origin + '/';
  const req = mod.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method: 'GET',
    agent: lib,
    headers: Object.assign(base, headers || {})
  }, function (res) {
    const code = res.statusCode || 0;
    if (code >= 300 && code < 400 && res.headers.location && (redirects || 0) < 3) {
      res.resume();
      const next = new URL(res.headers.location, u).href;
      return requestUpstream(next, headers, onResponse, onError, (redirects || 0) + 1, noReferer);
    }
    onResponse(res, u);
  });
  req.on('error', onError);
  req.setTimeout(25000, function () { req.destroy(new Error('upstream timeout')); });
  req.end();
  return req;
}

/* ---------------- 播放列表改写 ---------------- */
function rewritePlaylist(body, baseUrl) {
  // 已改写过（短链）就不再处理
  if (body.indexOf('/api/seg?k=') >= 0 && body.indexOf('/api/proxy?url=') < 0) return { body: body, changed: 0 };

  let changed = 0;
  let out = body.replace(/\/api\/proxy\?url=([A-Za-z0-9_%.\-~!$&'()*+,;=:@\/?]+)/g, function (m, enc) {
    let target;
    try { target = decodeURIComponent(enc); } catch (e) { return m; }
    const k = crypto.createHash('sha1').update(target).digest('hex').slice(0, 16);
    segMap.set(k, { url: target, t: Date.now() });
    changed++;
    return '/api/seg?k=' + k;
  });

  // 绝对地址或相对地址的分片/子列表（多数源给的是相对路径）
  if (out.indexOf('#EXT') >= 0) {
    const lines = out.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.charAt(0) === '#') continue;
      if (line.indexOf('/api/seg?k=') === 0) continue;
      let abs = line;
      if (!/^https?:\/\//i.test(line)) {
        try { abs = new URL(line, baseUrl).href; } catch (e) { continue; }
      }
      const k = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16);
      segMap.set(k, { url: abs, t: Date.now() });
      lines[i] = '/api/seg?k=' + k;
      changed++;
    }
    out = lines.join('\n');
  }
  return { body: out, changed: changed };
}

/* ---------------- 图片缓存（海报） ---------------- */
const IMG_RE = /\.(jpe?g|png|webp|gif|avif|bmp)(\?|$)/i;

function serveImage(req, res, url) {
  const file = segFileName(url);
  const full = path.join(CACHE_DIR, file);

  if (cacheIndex.has(file) && fs.existsSync(full)) {
    const info = cacheIndex.get(file);
    stats.hit++;
    touch(file);
    res.writeHead(200, {
      'Content-Type': info.type || guessImageType(url),
      'Content-Length': info.size,
      'Cache-Control': 'public, max-age=604800',
      'X-Img-Cache': 'HIT'
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  requestUpstream(url, {}, function (up) {
    if (up.statusCode !== 200) {
      up.resume();
      return proxyToNext(req, res);   // 直取失败就回落到 Next 代理，保证能显示
    }
    stats.miss++;
    const type = up.headers['content-type'] || guessImageType(url);
    const headersOut = {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=604800',
      'X-Img-Cache': 'MISS'
    };
    if (up.headers['content-length']) headersOut['Content-Length'] = up.headers['content-length'];
    res.writeHead(200, headersOut);

    let tmp = full + '.' + process.pid + '.tmp';
    let ws = null;
    let size = 0;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      ws = fs.createWriteStream(tmp);
      ws.on('error', function () { ws = null; });
    } catch (e) { ws = null; }

    up.on('data', function (chunk) {
      size += chunk.length;
      if (ws) { try { ws.write(chunk); } catch (e) { ws = null; } }
    });
    up.on('end', function () {
      if (!ws) return;
      ws.end(function () {
        try {
          fs.renameSync(tmp, full);
          cacheIndex.set(file, { size: size, mtime: Date.now(), type: type });
          cacheBytes += size;
          evictIfNeeded();
        } catch (e) {}
      });
    });
    up.pipe(res);
  }, function () {
    proxyToNext(req, res);
  }, 0, true);
}

function guessImageType(url) {
  if (/\.webp(\?|$)/i.test(url)) return 'image/webp';
  if (/\.png(\?|$)/i.test(url)) return 'image/png';
  if (/\.gif(\?|$)/i.test(url)) return 'image/gif';
  if (/\.avif(\?|$)/i.test(url)) return 'image/avif';
  return 'image/jpeg';
}

/* ---------------- 分片服务 ---------------- */
function isM3u8(url) {
  return /\.m3u8(\?|$)/i.test(url);
}

/* 嵌套播放列表（主列表 → 子列表）也要改写，否则分片仍是长链 */
function serveNestedPlaylist(req, res, url) {
  const hit = plCache.get(url);
  if (hit && Date.now() - hit.t < PL_TTL) {
    return sendPlaylist(req, res, hit.body, hit.ct, 'HIT');
  }
  let body = '';
  let tooBig = false;
  requestUpstream(url, {}, function (up) {
    if (up.statusCode !== 200) {
      res.writeHead(up.statusCode || 502);
      up.resume();
      res.end();
      return;
    }
    const ct = up.headers['content-type'] || 'application/vnd.apple.mpegurl';
    up.setEncoding('utf8');
    up.on('data', function (chunk) {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_PLAYLIST_BYTES) tooBig = true;
    });
    up.on('end', function () {
      if (tooBig) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('playlist too large');
        return;
      }
      const rw = rewritePlaylist(body, url);
      plCache.set(url, { body: rw.body, ct: ct, t: Date.now() });
      if (plCache.size > 200) plCache.delete(plCache.keys().next().value);
      sendPlaylist(req, res, rw.body, ct, 'MISS');
    });
  }, function () {
    if (!res.headersSent) { res.writeHead(502); res.end(); }
  });
}

function serveSegment(req, res, url) {
  if (isM3u8(url)) return serveNestedPlaylist(req, res, url);
  const file = segFileName(url);
  const full = path.join(CACHE_DIR, file);
  const hasRange = !!req.headers.range;

  if (!hasRange && cacheIndex.has(file) && fs.existsSync(full)) {
    const info = cacheIndex.get(file);
    stats.hit++;
    touch(file);
    res.writeHead(200, {
      'Content-Type': guessType(url),
      'Content-Length': info.size,
      'Cache-Control': 'public, max-age=86400',
      'X-Seg-Cache': 'HIT'
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  const headers = {};
  if (hasRange) headers['Range'] = req.headers.range;

  requestUpstream(url, headers, function (up) {
    if (up.statusCode !== 200 && up.statusCode !== 206) {
      res.writeHead(up.statusCode || 502);
      res.end();
      up.resume();
      return;
    }
    stats.miss++;
    const type = guessType(url);
    const headersOut = {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=86400',
      'X-Seg-Cache': hasRange ? 'BYPASS' : 'MISS'
    };
    if (up.headers['content-length']) headersOut['Content-Length'] = up.headers['content-length'];
    if (up.headers['content-range']) headersOut['Content-Range'] = up.headers['content-range'];
    if (up.headers['accept-ranges']) headersOut['Accept-Ranges'] = up.headers['accept-ranges'];
    res.writeHead(up.statusCode, headersOut);

    if (hasRange || up.statusCode === 206) {
      up.pipe(res);
      return;
    }

    // 落盘（tee），失败也不影响播放
    let tmp = full + '.' + process.pid + '.tmp';
    let ws = null;
    let size = 0;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      ws = fs.createWriteStream(tmp);
      ws.on('error', function () { ws = null; });
    } catch (e) { ws = null; }

    up.on('data', function (chunk) {
      size += chunk.length;
      stats.segBytes += chunk.length;
      if (ws) { try { ws.write(chunk); } catch (e) { ws = null; } }
    });
    up.on('end', function () {
      if (!ws) return;
      ws.end(function () {
        try {
          fs.renameSync(tmp, full);
          cacheIndex.set(file, { size: size, mtime: Date.now() });
          cacheBytes += size;
          evictIfNeeded();
        } catch (e) {}
      });
    });
    up.pipe(res);
  }, function () {
    if (!res.headersSent) { res.writeHead(502); res.end(); }
  });
}

function guessType(url) {
  if (/\.m4s(\?|$)/i.test(url)) return 'video/iso.segment';
  if (/\.mp4(\?|$)/i.test(url)) return 'video/mp4';
  if (/\.m4a(\?|$)/i.test(url)) return 'audio/mp4';
  if (/\.ts(\?|$)/i.test(url)) return 'video/mp2t';
  return 'application/octet-stream';
}

/* ---------------- 播放列表请求（经 Next 代理后改写） ---------------- */
function isPlaylistRequest(pathname, decoded) {
  if (pathname.indexOf('/api/proxy') !== 0) return null;
  if (!decoded) return null;
  if (!/\.m3u8(\?|$)/i.test(decoded) && !/\/playlist|\/index\.m3u8/i.test(decoded)) return null;
  return decoded;
}

/* ---------------- 主服务 ---------------- */
function proxyToNext(req, res) {
  const headers = Object.assign({}, req.headers);
  delete headers['accept-encoding'];   // 统一由本层决定压缩
  headers.host = '127.0.0.1:' + INTERNAL_PORT;

  const up = http.request({
    host: '127.0.0.1',
    port: INTERNAL_PORT,
    method: req.method,
    path: req.url,
    headers: headers,
    agent: agentHttp
  }, function (ur) {
    res.writeHead(ur.statusCode, ur.headers);
    ur.pipe(res);
  });
  up.on('error', function () {
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '2' });
      res.end('服务正在启动，请稍后刷新');
    } else {
      res.end();
    }
  });
  req.pipe(up);
  req.on('aborted', function () { up.destroy(); });
}

function handlePlaylist(req, res, decoded, u) {
  const hit = plCache.get(decoded);
  if (hit && Date.now() - hit.t < PL_TTL) {
    return sendPlaylist(req, res, hit.body, hit.ct, 'HIT');
  }
  let body = '';
  let tooBig = false;
  const headers = Object.assign({}, req.headers);
  delete headers['accept-encoding'];
  headers.host = '127.0.0.1:' + INTERNAL_PORT;
  const up = http.request({
    host: '127.0.0.1', port: INTERNAL_PORT, method: 'GET', path: req.url, headers: headers, agent: agentHttp
  }, function (ur) {
    if (ur.statusCode !== 200) {
      res.writeHead(ur.statusCode || 502);
      ur.pipe(res);
      return;
    }
    const ct = ur.headers['content-type'] || 'application/vnd.apple.mpegurl';
    ur.setEncoding('utf8');
    ur.on('data', function (chunk) {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_PLAYLIST_BYTES) { tooBig = true; }
    });
    ur.on('end', function () {
      if (tooBig) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('playlist too large');
        return;
      }
      const rw = rewritePlaylist(body, decoded);
      plCache.set(decoded, { body: rw.body, ct: ct, t: Date.now() });
      if (plCache.size > 200) plCache.delete(plCache.keys().next().value);
      sendPlaylist(req, res, rw.body, ct, 'MISS');
    });
  });
  up.on('error', function () {
    if (!res.headersSent) { res.writeHead(502); res.end(); }
  });
  up.end();
}

function sendPlaylist(req, res, body, ct, tag) {
  const buf = Buffer.from(body, 'utf8');
  const accept = String(req.headers['accept-encoding'] || '');
  const headers = {
    'Content-Type': ct,
    'Cache-Control': 'public, max-age=10',
    'X-Playlist-Cache': tag
  };
  if (accept.indexOf('gzip') >= 0) {
    zlib.gzip(buf, function (err, gz) {
      if (err) {
        res.writeHead(200, Object.assign({ 'Content-Length': buf.length }, headers));
        res.end(buf);
        return;
      }
      res.writeHead(200, Object.assign({ 'Content-Encoding': 'gzip', 'Content-Length': gz.length }, headers));
      res.end(gz);
    });
  } else {
    res.writeHead(200, Object.assign({ 'Content-Length': buf.length }, headers));
    res.end(buf);
  }
}

function createServer() {
  return http.createServer(function (req, res) {
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { return proxyToNext(req, res); }

    if (process.env.GW_LOG === '1' &&
        (u.pathname.indexOf('/api/proxy') === 0 || u.pathname.indexOf('/api/seg') === 0 || u.pathname.indexOf('/api/lib') === 0)) {
      const d = u.searchParams.get('url') ? decodeURIComponent(u.searchParams.get('url')).slice(0, 110) : '';
      console.log('[gw] ' + req.method + ' ' + u.pathname + ' ' + d);
    }

    if (u.pathname === '/api/seg') {
      const k = u.searchParams.get('k') || '';
      const rec = segMap.get(k);
      if (!rec || Date.now() - rec.t > SEG_TTL) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('segment link expired');
        return;
      }
      return serveSegment(req, res, rec.url);
    }

    if (u.pathname === '/api/lib/stats') {
      const body = JSON.stringify({
        segCache: { hit: stats.hit, miss: stats.miss, bytes: cacheBytes, max: SEG_MAX_BYTES },
        playlists: plCache.size,
        segLinks: segMap.size
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    let decoded = '';
    if (u.pathname.indexOf('/api/proxy') === 0) {
      decoded = u.searchParams.get('url') || '';
    }
    if (decoded && IMG_RE.test(decoded)) return serveImage(req, res, decoded);
    const pl = isPlaylistRequest(u.pathname, decoded);
    if (pl) return handlePlaylist(req, res, decoded, u);

    return proxyToNext(req, res);
  });
}

function waitForInternal(cb, tries) {
  const n = tries || 0;
  const sock = http.request({ host: '127.0.0.1', port: INTERNAL_PORT, path: '/', method: 'GET', timeout: 800 }, function (r) {
    r.resume();
    cb(true);
  });
  sock.on('error', function () {
    if (n > 100) { cb(false); return; }
    setTimeout(function () { waitForInternal(cb, n + 1); }, 150);
  });
  sock.on('timeout', function () { sock.destroy(); });
  sock.end();
}

function start(publicPort, hostname) {
  ensureCacheDir();
  waitForInternal(function () {
    const server = createServer();
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.listen(publicPort, hostname || '0.0.0.0', function () {
      console.log('[gateway] listening on ' + (hostname || '0.0.0.0') + ':' + publicPort +
        ' -> next 127.0.0.1:' + INTERNAL_PORT + ' | seg cache ' + Math.round(SEG_MAX_BYTES / 1048576) + 'MB');
    });
    server.on('error', function (err) {
      console.error('[gateway] listen failed: ' + (err && err.message));
      process.exit(1);
    });
  });
}

module.exports = { start: start, INTERNAL_PORT: INTERNAL_PORT };
