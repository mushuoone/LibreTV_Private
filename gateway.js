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
const dns = require('dns');
const fs = require('fs');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const INTERNAL_PORT = parseInt(process.env.INTERNAL_PORT, 10) || 3111;
const SEG_MAX_BYTES = (parseInt(process.env.SEG_CACHE_MB, 10) || 2048) * 1024 * 1024;
const SEG_TTL = 6 * 3600 * 1000;
const PL_TTL = 60 * 1000;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;

function envInt(name, def, min) {
  const n = parseInt(process.env[name], 10);
  return isNaN(n) ? def : Math.max(min, n);
}

// 预取：播放到第 N 片时，后台按顺序把后面几片先下到磁盘（0 = 关闭）
const PREFETCH_SEGS = envInt('PREFETCH_SEGS', 6, 0);
const PREFETCH_CONC = envInt('PREFETCH_CONC', 2, 1);
// 源站实测低于这个速率就不预取：预取会跟当前播放抢同一条带宽，越抢越卡
const PREFETCH_MIN_BPS = envInt('PREFETCH_MIN_KBPS', 150, 1) * 1024;
const PL_ACTIVE_MS = 120 * 1000;   // 列表超过这么久没被播放请求，就不再预取

const CACHE_DIR = path.join(__dirname, '.seg-cache');

/* ---------------- DoH 解析 + 多 IP 优选 ----------------
 * 校园 DNS 对部分源站域名直接 SERVFAIL（实测 p.bfp261112.com / c1.rrcdnbf6.com），
 * 但同一域名走 DoH 能正常解析。这里给回源请求换一个 lookup：
 *   1) 先用 DoH(A 记录) 解析，结果缓存 DOH_TTL_MS；
 *   2) 对前 DOH_MAX_IPS 个 IP 并行做 TCP 443 握手，取最快的一个；
 *   3) DoH 不可用时回落系统 DNS，保证不改变原有行为。
 * 开关：DOH_ENABLE=0 关闭；DOH_URL 换解析服务；IP_PROBE_TIMEOUT_MS 调整握手预算。
 */
const DOH_ENABLED = process.env.DOH_ENABLE !== '0';
const DOH_URL = process.env.DOH_URL || 'https://223.5.5.5/resolve';
const DOH_TIMEOUT = envInt('DOH_TIMEOUT_MS', 1200, 200);
const IP_PROBE_TIMEOUT = envInt('IP_PROBE_TIMEOUT_MS', 2000, 200);
const DOH_TTL = envInt('DOH_TTL_MS', 10 * 60 * 1000, 30000);
const DOH_FAIL_TTL = 60 * 1000;
const DOH_MAX_IPS = envInt('DOH_MAX_IPS', 6, 1);
// 建连预算：实测境外节点 TLS 握手 p50 456–1219 ms、偶发 2.8 s，1.5 s 会误杀正常源；
// 默认 2.5 s（比原来的 25 s 快 10 倍），只追国内源可下调到 1500
const UPSTREAM_CONNECT_TIMEOUT = envInt('UPSTREAM_CONNECT_TIMEOUT_MS', 2500, 200);

const rankCache = new Map();   // host -> { list: [{ ip, rank, ms }], expiresAt }
const dohCache = new Map();    // host -> { ips, expiresAt }
const bannedIp = new Map();    // host -> Map(ip -> 解禁时间)：建连失败过的 IP 先避开
const ipUsed = new Map();      // host -> 本次实际使用的 IP（失败时用于拉黑）
const dnsStats = { dohOk: 0, dohFail: 0, picked: 0, probeFail: 0, fallback: 0, banned: 0 };
const IP_RETRY_MAX = envInt('IP_RETRY_MAX', 2, 0);
const BAN_TTL = envInt('IP_BAN_MS', 5 * 60 * 1000, 10000);
let lastPick = '';

function isBanned(host, ip) {
  const m = bannedIp.get(host);
  if (!m) return false;
  const exp = m.get(ip);
  if (!exp) return false;
  if (exp <= Date.now()) { m.delete(ip); return false; }
  return true;
}

function banCurrent(host) {
  const ip = ipUsed.get(host);
  ipUsed.delete(host);
  if (!ip) return false;
  let m = bannedIp.get(host);
  if (!m) { m = new Map(); bannedIp.set(host, m); }
  m.set(ip, Date.now() + BAN_TTL);
  if (bannedIp.size > 500) bannedIp.delete(bannedIp.keys().next().value);
  dnsStats.banned++;
  lastPick = host + ' 弃用 ' + ip + '（' + BAN_TTL / 1000 + 's 内不再选）';
  return true;
}

// 探测一个 IP：优先做 TLS 握手（能排除「TCP 通但被重置」的坏节点），失败再退回 TCP 连通性
function probeIp(ip, host, cb) {
  const sock = require('tls').connect({ host: ip, port: 443, servername: host, rejectUnauthorized: false, timeout: IP_PROBE_TIMEOUT });
  let done = false;
  const t0 = Date.now();
  function finish(rank) {
    if (done) return;
    done = true;
    try { sock.destroy(); } catch (e) {}
    cb(rank);
  }
  sock.once('secureConnect', function () { finish({ ok: true, rank: 0, ms: Date.now() - t0 }); });
  sock.once('timeout', function () {
    // TLS 没握上手，再看 TCP 是否至少能连（部分源只开 80 端口）
    const s2 = net.connect({ host: ip, port: 443, timeout: 600 });
    let d2 = false;
    const fin = function (ok) {
      if (d2) return;
      d2 = true;
      try { s2.destroy(); } catch (e) {}
      finish(ok ? { ok: true, rank: 1, ms: Date.now() - t0 } : null);
    };
    s2.once('connect', function () { fin(true); });
    s2.once('timeout', function () { fin(false); });
    s2.once('error', function () { fin(false); });
  });
  sock.once('error', function () { finish(null); });
}

function lookupSystem(host, cb) {
  let settled = false;
  const timer = setTimeout(function () { if (!settled) { settled = true; cb(null); } }, DOH_TIMEOUT);
  dns.lookup(host, function (e, address) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    cb(e ? null : address);
  });
}

function pickIp(host, cb) {
  // 排名缓存：一次探测把候选按「TLS 握手快 → TCP 可达 → 不可用」排好，
  // 之后失败重试直接取下一个，不用再花 2 s 重新探测
  const ranked = rankCache.get(host);
  if (ranked && ranked.expiresAt > Date.now()) {
    const next = ranked.list.filter(function (x) { return !isBanned(host, x.ip); })[0];
    if (next) {
      lastPick = host + ' -> ' + next.ip + ' (' + (next.rank === 0 ? 'TLS ' : 'TCP ') + next.ms + 'ms/缓存)';
      return cb(null, { ip: next.ip, family: net.isIPv6(next.ip) ? 6 : 4, via: 'rank', rtt: next.ms });
    }
    rankCache.delete(host);   // 候选都被拉黑了，重新探测
  }
  // 系统 DNS 与 DoH 一起做候选：校园 DNS 能解析的不劣化，解析不了的由 DoH 补上
  let sysIp = null;
  let pendingSrc = 2;
  let dohIps = [];
  function onSrc() {
    if (--pendingSrc > 0) return;
    let cand = [sysIp].concat(dohIps).filter(Boolean);
    cand = cand.filter(function (ip, i) { return cand.indexOf(ip) === i; }).slice(0, DOH_MAX_IPS + 1);
    cand = cand.filter(function (ip) { return !isBanned(host, ip); });
    if (!cand.length) {
      bannedIp.delete(host);
      cand = [sysIp].concat(dohIps).filter(Boolean);
      cand = cand.filter(function (ip, i) { return cand.indexOf(ip) === i; }).slice(0, DOH_MAX_IPS + 1);
    }
    if (!cand.length) { dnsStats.fallback++; return cb(new Error('dns failed')); }
    let left = cand.length;
    const list = [];
    cand.forEach(function (ip) {
      probeIp(ip, host, function (rank) {
        if (rank) list.push({ ip: ip, rank: rank.rank, ms: rank.ms });
        if (--left > 0) return;
        if (!list.length) {
          dnsStats.probeFail++;
          const fallbackList = [{ ip: cand[0], rank: 2, ms: 0 }];
          rankCache.set(host, { list: fallbackList, expiresAt: Date.now() + DOH_FAIL_TTL });
          return cb(null, { ip: cand[0], family: 4, via: 'noprobe' });
        }
        list.sort(function (a, b) { return a.rank - b.rank || a.ms - b.ms; });
        rankCache.set(host, { list: list, expiresAt: Date.now() + DOH_TTL });
        if (rankCache.size > 500) rankCache.delete(rankCache.keys().next().value);
        dnsStats.picked++;
        lastPick = host + ' -> ' + list[0].ip + ' (' + (list[0].rank === 0 ? 'TLS ' : 'TCP ') + list[0].ms + 'ms/' + cand.length + ')';
        cb(null, { ip: list[0].ip, family: net.isIPv6(list[0].ip) ? 6 : 4, via: 'pick', rtt: list[0].ms });
      });
    });
  }
  lookupSystem(host, function (ip) { sysIp = ip; onSrc(); });
  askDoh(host, function (err, ips) {
    dohIps = (!err && ips) ? ips.slice(0, DOH_MAX_IPS) : [];
    onSrc();
  });
}

function askDoh(host, cb) {
  const hit = dohCache.get(host);
  if (hit && hit.expiresAt > Date.now()) return cb(null, hit.ips);
  let u;
  try { u = new URL(DOH_URL + '?name=' + encodeURIComponent(host) + '&type=A'); } catch (e) { return cb(e); }
  const mod = u.protocol === 'https:' ? https : http;
  const req = mod.get(u, { headers: { 'Accept': 'application/dns-json' }, timeout: DOH_TIMEOUT }, function (r) {
    let body = '';
    r.setEncoding('utf8');
    r.on('data', function (c) { if (body.length < 65536) body += c; });
    r.on('end', function () {
      let ips = [];
      try {
        const j = JSON.parse(body);
        ips = (j.Answer || []).filter(function (a) { return a.type === 1; }).map(function (a) { return a.data; });
      } catch (e) {}
      if (!ips.length) { dnsStats.dohFail++; return cb(new Error('doh empty')); }
      dohCache.set(host, { ips: ips, expiresAt: Date.now() + DOH_TTL });
      if (dohCache.size > 500) dohCache.delete(dohCache.keys().next().value);
      dnsStats.dohOk++;
      cb(null, ips);
    });
  });
  req.on('timeout', function () { req.destroy(new Error('doh timeout')); });
  req.on('error', cb);
}

// 只接管域名解析；IP 直连、本机回环与关闭开关时行为完全不变
function fastLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  const wantAll = !!(options && options.all);
  if (!DOH_ENABLED || !hostname || net.isIP(hostname) || hostname === 'localhost') {
    return dns.lookup(hostname, options || {}, cb);
  }
  pickIp(hostname, function (err, rec) {
    if (err) return dns.lookup(hostname, options || {}, cb);
    ipUsed.set(hostname, rec.ip);
    if (wantAll) return cb(null, [{ address: rec.ip, family: rec.family }]);
    cb(null, rec.ip, rec.family);
  });
}

const agentHttp = new http.Agent({ keepAlive: true, maxSockets: 12, lookup: fastLookup });
const agentHttps = new https.Agent({ keepAlive: true, maxSockets: 12, lookup: fastLookup });

const segMap = new Map();      // k -> { url, t, pl, idx }
const plCache = new Map();     // url -> { body, ct, t }
const plSegs = new Map();      // 播放列表 -> { keys: [k...], t }
const inflight = new Map();    // 分片文件 -> 下载任务（客户端与预取共用，避免重复回源）
const prefetchQueue = [];
let prefetchActive = 0;
let lastClientSpeed = 0;   // 最近一次「带客户端」的分片下载速率（B/s）
const stats = {
  hit: 0, miss: 0, segBytes: 0, plSaved: 0, cloudImg: 0,
  prefetchStarted: 0, prefetchHit: 0
};

/* ---------------- 云端代取图片（校园网到图床不通时用） ---------------- */
const CLOUD_BASE = (process.env.CLOUD_BASE || '').replace(/\/+$/, '');
const CLOUD_SHARECODE = process.env.CLOUD_SHARECODE || '';
const CLOUD_PASSWORD = process.env.CLOUD_PASSWORD || '';
const cloudAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
let cloudCookie = '';

function cloudSignIn() {
  return new Promise(function (resolve, reject) {
    if (!CLOUD_BASE) return reject(new Error('未配置 CLOUD_BASE'));
    const jar = [];
    const u = new URL(CLOUD_BASE + '/?sharecode=' + encodeURIComponent(CLOUD_SHARECODE));
    https.get(u, { agent: cloudAgent, timeout: 15000 }, function (r) {
      const setC = r.headers['set-cookie'];
      if (setC) setC.forEach(function (c) { jar.push(c.split(';')[0]); });
      r.resume();
      r.on('end', function () {
        const body = JSON.stringify({ password: CLOUD_PASSWORD });
        const req = https.request({
          method: 'POST',
          hostname: u.hostname,
          path: '/api/auth',
          agent: cloudAgent,
          timeout: 15000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'Cookie': jar.join('; ')
          }
        }, function (res) {
          const more = res.headers['set-cookie'];
          if (more) more.forEach(function (c) { jar.push(c.split(';')[0]); });
          res.resume();
          res.on('end', function () {
            if (res.statusCode !== 200) return reject(new Error('云端登录失败 ' + res.statusCode));
            cloudCookie = jar.join('; ');
            resolve(cloudCookie);
          });
        });
        req.on('error', reject);
        req.end(body);
      });
    }).on('error', reject);
  });
}

function fetchViaCloud(url, onResponse, onError) {
  const target = CLOUD_BASE + '/api/proxy?url=' + encodeURIComponent(url);
  function go(retry) {
    const u = new URL(target);
    const req = https.get(u, {
      agent: cloudAgent,
      timeout: 25000,
      headers: { 'Cookie': cloudCookie, 'Accept': 'image/*,*/*' }
    }, function (r) {
      if ((r.statusCode === 401 || r.statusCode === 403 || r.statusCode === 302) && retry) {
        r.resume();
        cloudSignIn().then(function () { go(false); }, onError);
        return;
      }
      onResponse(r);
    });
    req.on('error', onError);
    req.end();
  }
  if (cloudCookie) return go(true);
  cloudSignIn().then(function () { go(true); }, onError);
}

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
const NET_ERR = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ENOTFOUND|connect timeout/i;

function requestUpstream(url, headers, onResponse, onError, redirects, noReferer, attempt) {
  let u;
  try { u = new URL(url); } catch (e) { return onError(e); }
  const mod = u.protocol === 'https:' ? https : http;
  const lib = u.protocol === 'https:' ? agentHttps : agentHttp;
  const base = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    'Accept': '*/*'
  };
  if (!noReferer) base['Referer'] = u.origin + '/';
  let gotResponse = false;
  const req = mod.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method: 'GET',
    agent: lib,
    headers: Object.assign(base, headers || {})
  }, function (res) {
    gotResponse = true;
    relax();
    const code = res.statusCode || 0;
    if (code >= 300 && code < 400 && res.headers.location && (redirects || 0) < 3) {
      res.resume();
      const next = new URL(res.headers.location, u).href;
      return requestUpstream(next, headers, onResponse, onError, (redirects || 0) + 1, noReferer);
    }
    onResponse(res, u);
  });
  req.on('error', function (err) {
    // 建连阶段就失败 → 拉黑这个 IP 并换一个重试，避免一个坏节点把整个源判死
    if (!gotResponse && (attempt || 0) < IP_RETRY_MAX && NET_ERR.test(String(err && err.message)) && banCurrent(u.hostname)) {
      return requestUpstream(url, headers, onResponse, onError, redirects, noReferer, (attempt || 0) + 1);
    }
    onError(err);
  });
  // 建连预算 1.5 s（含 TLS 握手），超时立刻判死；连上后恢复 25 s 传输超时
  let relaxed = false;
  let connectTimer = null;
  function relax() {
    if (relaxed) return;
    relaxed = true;
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    if (!req.destroyed) req.setTimeout(25000, function () { req.destroy(new Error('upstream timeout')); });
  }
  req.setTimeout(UPSTREAM_CONNECT_TIMEOUT, function () { req.destroy(new Error('upstream connect timeout')); });
  req.on('socket', function (sock) {
    // keep-alive 复用的连接没有握手阶段，直接放宽
    const handshaking = u.protocol === 'https:' ? sock.secureConnecting : sock.connecting;
    if (!handshaking) return relax();
    sock.once(u.protocol === 'https:' ? 'secureConnect' : 'connect', relax);
    // 有些节点 TCP 通了但 TLS 永远不完成，socket idle 超时会被握手流量不断重置，这里加硬超时
    connectTimer = setTimeout(function () {
      if (!relaxed) req.destroy(new Error('upstream connect timeout'));
    }, UPSTREAM_CONNECT_TIMEOUT);
    if (connectTimer.unref) connectTimer.unref();
  });
  req.end();
  return req;
}

/*
 * 上游流异常收尾：源站中途 RST 时 pipe 不会关闭下游，浏览器会一直转圈。
 * 统一在 error / aborted / 未完整结束的 close 时收尾（未发头则回 502）。
 */
function guardUpstream(up, res) {
  let settled = false;
  function done() {
    if (settled) return;
    settled = true;
    if (!res.headersSent) {
      if (process.env.GW_LOG === '1') console.log('[gw] upstream cut -> 502');
      try { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); } catch (e) {}
      try { res.end(); } catch (e) {}
      return;
    }
    // 已经发过头且声明了 Content-Length：礼貌 end 会让客户端一直等剩余字节，必须直接断链
    if (process.env.GW_LOG === '1') console.log('[gw] upstream cut -> destroy');
    try { res.destroy(); } catch (e) {}
  }
  res.on('error', function () {});   // destroy 后 pipe 仍可能写，吞掉即可
  up.once('error', done);
  up.once('aborted', done);
  up.once('close', function () { if (!up.complete) done(); });
  return function markOk() { settled = true; };
}

/* ---------------- 播放列表改写 ---------------- */
function rewritePlaylist(body, baseUrl, plKey) {
  // 已改写过（短链）就不再处理
  if (body.indexOf('/api/seg?k=') >= 0 && body.indexOf('/api/proxy?url=') < 0) {
    return { body: body, changed: 0, keys: [] };
  }

  let changed = 0;
  const keys = [];

  // 登记一条地址，返回短链；pl/idx 用于预取定位
  function register(target) {
    const k = crypto.createHash('sha1').update(target).digest('hex').slice(0, 16);
    segMap.set(k, { url: target, t: Date.now(), pl: plKey || '', idx: keys.length });
    keys.push(k);
    changed++;
    return '/api/seg?k=' + k;
  }

  let out = body.replace(/\/api\/proxy\?url=([A-Za-z0-9_%.\-~!$&'()*+,;=:@\/?]+)/g, function (m, enc) {
    let target;
    try { target = decodeURIComponent(enc); } catch (e) { return m; }
    return register(target);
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
      lines[i] = register(abs);
    }
    out = lines.join('\n');

    // #EXT-X-MAP / #EXT-X-KEY 里的 URI 也要走短链，否则 fMP4 初始化段与密钥会 404
    out = out.replace(/#(EXT-X-MAP|EXT-X-KEY):([^\n]*?)URI="([^"]+)"/g, function (m, tag, mid, uri) {
      if (uri.indexOf('data:') === 0 || uri.indexOf('/api/seg') === 0) return m;
      let abs;
      if (uri.indexOf('/api/proxy?url=') === 0) {
        try { abs = decodeURIComponent(uri.slice('/api/proxy?url='.length)); } catch (e) { return m; }
      } else if (/^https?:\/\//i.test(uri)) {
        abs = uri;
      } else {
        try { abs = new URL(uri, baseUrl).href; } catch (e) { return m; }
      }
      const k = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16);
      segMap.set(k, { url: abs, t: Date.now(), pl: plKey || '', idx: -1 });
      return '#' + tag + ':' + mid + 'URI="/api/seg?k=' + k + '"';
    });
  }

  if (plKey && keys.length) {
    plSegs.set(plKey, { keys: keys, t: Date.now() });
    if (plSegs.size > 80) plSegs.delete(plSegs.keys().next().value);
  }
  // 长跑时避免 segMap 无限增长
  if (segMap.size > 50000) {
    const it = segMap.keys();
    for (let i = 0; i < 5000; i++) {
      const r = it.next();
      if (r.done) break;
      segMap.delete(r.value);
    }
  }
  return { body: out, changed: changed, keys: keys };
}

/* ---------------- 图片缓存（海报） ---------------- */
const IMG_RE = /\.(jpe?g|png|webp|gif|avif|bmp)(\?|$)/i;

const imgInflight = new Map();   // file -> [重入回调]
const imgFailed = new Map();     // file -> 失败截止时间（短负缓存，避免同图并发风暴）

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

  const failUntil = imgFailed.get(file);
  if (failUntil && failUntil > Date.now()) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('image unavailable');
    return;
  }

  // 同一张图并发请求只回源一次：其余等首个请求落盘后重新走缓存
  const waiters = imgInflight.get(file);
  if (waiters) {
    waiters.push(function () { serveImage(req, res, url); });
    return;
  }
  imgInflight.set(file, []);
  let released = false;
  function release(ok) {
    if (released) return;
    released = true;
    if (!ok) imgFailed.set(file, Date.now() + 10000);
    if (imgFailed.size > 500) imgFailed.delete(imgFailed.keys().next().value);
    const list = imgInflight.get(file) || [];
    imgInflight.delete(file);
    list.forEach(function (fn) { try { fn(); } catch (e) {} });
  }
  // 兜底：任何收尾路径都释放等待者，避免把并发请求永久挂住
  res.once('close', function () {
    setTimeout(function () { release(cacheIndex.has(file) && fs.existsSync(full)); }, 30);
  });

  // 配了云端代取就先走云端（校园网直连图床通常不通，先直连会白等 10 秒）
  if (CLOUD_BASE && CLOUD_PASSWORD) {
    return serveImageViaCloud(req, res, url, release);
  }
  serveImageDirect(req, res, url, release);
}

function serveImageDirect(req, res, url, release) {
  const file = segFileName(url);
  const full = path.join(CACHE_DIR, file);

  requestUpstream(url, {}, function (up) {
    if (up.statusCode !== 200) {
      if (process.env.GW_LOG === '1') console.log('[gw] img ' + up.statusCode + ' ' + url.slice(0, 100));
      // 只有可能被防盗链拦掉的 401/403/418 才值得交给 Next 再试一次（它会带 Referer）
      // 404/410 这类直接回给浏览器，避免白等 Next 的 8 s 超时
      if (up.statusCode === 401 || up.statusCode === 403 || up.statusCode === 418) {
        up.resume();
        return proxyToNext(req, res);
      }
      res.writeHead(up.statusCode || 502, { 'Content-Type': up.headers['content-type'] || 'text/plain; charset=utf-8' });
      guardUpstream(up, res);
      up.pipe(res);
      return;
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

    const tmp = full + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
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
        release(true);
      });
    });
    guardUpstream(up, res);
    up.pipe(res);
  }, function (err) {
    // 网络层已经判死（DNS/握手/建连），再交给 Next 只会再等一遍，直接 502 让前端更快切源
    if (process.env.GW_LOG === '1') console.log('[gw] img direct fail ' + url.slice(0, 100) + ' :: ' + (err && err.message));
    release(false);
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('image unavailable'); }
  }, 0, true);
}

/* 由云端代为取图（校园网到图床不通时） */
function serveImageViaCloud(req, res, url, release) {
  fetchViaCloud(url, function (up) {
    if (up.statusCode !== 200) {
      up.resume();
      if (!res.headersSent) serveImageDirect(req, res, url, release);
      return;
    }
    stats.cloudImg++;
    const type = up.headers['content-type'] || guessImageType(url);
    const headersOut = {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=604800',
      'X-Img-Cache': 'CLOUD'
    };
    if (up.headers['content-length']) headersOut['Content-Length'] = up.headers['content-length'];
    res.writeHead(200, headersOut);

    const file = segFileName(url);
    const full = path.join(CACHE_DIR, file);
    const tmp = full + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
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
        release(true);
      });
    });
    guardUpstream(up, res);
    up.pipe(res);
  }, function () {
    if (!res.headersSent) serveImageDirect(req, res, url, release);   // 云端也失败 → 再试直连
  });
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
    guardUpstream(up, res);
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
      const rw = rewritePlaylist(body, url, url);
      plCache.set(url, { body: rw.body, ct: ct, t: Date.now() });
      if (plCache.size > 200) plCache.delete(plCache.keys().next().value);
      sendPlaylist(req, res, rw.body, ct, 'MISS');
    });
  }, function () {
    if (!res.headersSent) { res.writeHead(502); res.end(); }
  });
}

function parseRange(header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  return {
    start: m[1] === '' ? null : parseInt(m[1], 10),
    end: m[2] === '' ? null : parseInt(m[2], 10)
  };
}

function segHeaders(url, tag, extra) {
  return Object.assign({
    'Content-Type': guessType(url),
    'Cache-Control': 'public, max-age=86400',
    'X-Seg-Cache': tag
  }, extra || {});
}

function sendCachedFile(req, res, url, full, size, range) {
  if (!range) {
    res.writeHead(200, segHeaders(url, 'HIT', { 'Content-Length': size, 'Accept-Ranges': 'bytes' }));
    fs.createReadStream(full).pipe(res);
    return;
  }
  let start = range.start;
  let end = range.end;
  if (start === null) {
    // bytes=-N：取末尾 N 字节
    start = Math.max(0, size - (end || 0));
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (start >= size || start > end) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    res.end();
    return;
  }
  res.writeHead(206, segHeaders(url, 'HIT-RANGE', {
    'Content-Length': end - start + 1,
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Accept-Ranges': 'bytes'
  }));
  const rs = fs.createReadStream(full, { start: start, end: end });
  rs.on('error', function () { res.end(); });
  rs.pipe(res);
}

// 非 0 起点的 Range 走透传（无法整片落盘），保持原有行为
function passthroughRange(req, res, url) {
  requestUpstream(url, { Range: req.headers.range }, function (up) {
    if (up.statusCode !== 200 && up.statusCode !== 206) {
      up.resume();
      res.writeHead(up.statusCode || 502);
      res.end();
      return;
    }
    stats.miss++;
    const out = segHeaders(url, 'BYPASS');
    if (up.headers['content-length']) out['Content-Length'] = up.headers['content-length'];
    if (up.headers['content-range']) out['Content-Range'] = up.headers['content-range'];
    if (up.headers['accept-ranges']) out['Accept-Ranges'] = up.headers['accept-ranges'];
    res.writeHead(up.statusCode, out);
    guardUpstream(up, res);
    up.pipe(res);
  }, function () {
    if (!res.headersSent) { res.writeHead(502); res.end(); }
  });
}

/*
 * 一个分片只回源一次：客户端请求与预取共用同一个任务。
 * 未命中磁盘时边下发边落盘；预取任务没有客户端，只落盘。
 */
function startDownload(url, file, full, onDone) {
  const job = {
    file: file, url: url, size: 0, length: 0,
    ok: false, ws: null, clients: [], waiters: [], done: false,
    startedAt: Date.now(), hadClient: false
  };
  inflight.set(file, job);

  function closeClients() {
    job.clients.forEach(function (c) { try { c.end(); } catch (e) {} });
    job.clients.length = 0;
  }

  function fail() {
    if (job.done) return;
    job.done = true;
    inflight.delete(file);
    if (job.hadClient) lastClientSpeed = 0;   // 播放都拉不动，先别再预取抢带宽
    if (job.ws) { try { job.ws.destroy(); } catch (e) {} job.ws = null; }
    try { fs.unlinkSync(full + '.' + process.pid + '.tmp'); } catch (e) {}
    job.waiters.splice(0).forEach(function (w) {
      if (!w.headersSent) w.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      try { w.end('segment unavailable'); } catch (e) {}
    });
    closeClients();
    if (onDone) onDone(false);
    drainPrefetch();
  }

  function finish() {
    if (job.done) return;
    job.done = true;
    inflight.delete(file);
    if (job.hadClient && job.size > 0) {
      lastClientSpeed = job.size / Math.max(0.2, (Date.now() - job.startedAt) / 1000);
    }
    const ws = job.ws;
    job.ws = null;
    const commit = function () {
      let exists = fs.existsSync(full);
      if (!exists && ws) {
        try {
          fs.renameSync(full + '.' + process.pid + '.tmp', full);
          exists = true;
        } catch (e) { exists = false; }
      }
      if (exists) {
        cacheIndex.set(file, { size: job.size, mtime: Date.now() });
        cacheBytes += job.size;
        evictIfNeeded();
      } else {
        try { fs.unlinkSync(full + '.' + process.pid + '.tmp'); } catch (e) {}
      }
      job.waiters.splice(0).forEach(function (w) {
        if (w.destroyed) return;
        if (exists) sendCachedFile(w.req, w, url, full, job.size, parseRange(w.headers.range));
        else { if (!w.headersSent) w.writeHead(502); w.end(); }
      });
      closeClients();
      if (onDone) onDone(true);
      drainPrefetch();
    };
    if (ws) ws.end(commit); else commit();
  }

  requestUpstream(url, {}, function (up) {
    if (up.statusCode !== 200) {
      up.resume();
      fail();
      return;
    }
    stats.miss++;
    job.ok = true;
    job.length = parseInt(up.headers['content-length'], 10) || 0;
    job.clients.forEach(function (c) {
      if (c.destroyed || c.headersSent) return;
      c.writeHead(200, segHeaders(url, 'MISS', job.length ? { 'Content-Length': job.length } : null));
    });
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      job.ws = fs.createWriteStream(full + '.' + process.pid + '.tmp');
      job.ws.on('error', function () { job.ws = null; });
    } catch (e) { job.ws = null; }

    up.on('data', function (chunk) {
      job.size += chunk.length;
      stats.segBytes += chunk.length;
      if (job.ws) { try { job.ws.write(chunk); } catch (e) { job.ws = null; } }
      job.clients.forEach(function (c) { try { c.write(chunk); } catch (e) {} });
    });
    up.on('end', finish);
    up.on('error', fail);
    up.on('aborted', fail);
  }, fail);

  return job;
}

function attachSegment(job, res, url) {
  if (job.done) {
    const full = path.join(CACHE_DIR, job.file);
    if (cacheIndex.has(job.file) && fs.existsSync(full)) {
      return sendCachedFile(res.req, res, url, full, cacheIndex.get(job.file).size, parseRange(res.req.headers.range));
    }
    res.writeHead(502);
    res.end();
    return;
  }
  // 已经开始拉了：等落盘后整片发，避免半截流配错的 Content-Length
  if (job.size > 0) { job.hadClient = true; job.waiters.push(res); return; }
  // 上游还没回响应头时先挂上，由 startDownload 统一下发头
  if (job.ok) res.writeHead(200, segHeaders(url, 'MISS', job.length ? { 'Content-Length': job.length } : null));
  job.hadClient = true;
  job.clients.push(res);
}

// 播放到某一片时，把后面的分片排进预取队列
function noteSegmentRequest(key, rec) {
  if (!PREFETCH_SEGS || rec.idx < 0) return;
  const pl = plSegs.get(rec.pl);
  if (pl) pl.t = Date.now();
  for (let i = prefetchQueue.length - 1; i >= 0; i--) {
    const q = prefetchQueue[i];
    if (q.pl === rec.pl && q.idx <= rec.idx) prefetchQueue.splice(i, 1);
  }
  if (!pl || rec.idx == null) return;
  for (let i = rec.idx + 1; i <= rec.idx + PREFETCH_SEGS && i < pl.keys.length; i++) {
    const r = segMap.get(pl.keys[i]);
    if (!r || isM3u8(r.url)) continue;
    const file = segFileName(r.url);
    if (cacheIndex.has(file) || inflight.has(file)) continue;
    if (prefetchQueue.some(function (q) { return q.file === file; })) continue;
    if (prefetchQueue.length >= 40) break;
    prefetchQueue.push({
      url: r.url, file: file, full: path.join(CACHE_DIR, file),
      idx: i, pl: rec.pl, exp: Date.now() + 90000
    });
  }
  drainPrefetch();
}

function drainPrefetch() {
  // 还没有实测过播放速率，或源站太慢：预取只会跟播放抢带宽
  if (!lastClientSpeed || lastClientSpeed < PREFETCH_MIN_BPS) return;
  while (prefetchActive < PREFETCH_CONC && prefetchQueue.length) {
    const item = prefetchQueue.shift();
    if (item.exp < Date.now()) continue;
    if (cacheIndex.has(item.file) || inflight.has(item.file)) continue;
    const pl = plSegs.get(item.pl);
    if (!pl || Date.now() - pl.t > PL_ACTIVE_MS) continue;
    prefetchActive++;
    stats.prefetchStarted++;
    startDownload(item.url, item.file, item.full, function () {
      prefetchActive--;
      drainPrefetch();
    });
  }
}

function serveSegment(req, res, url) {
  if (isM3u8(url)) return serveNestedPlaylist(req, res, url);
  const file = segFileName(url);
  const full = path.join(CACHE_DIR, file);
  const range = parseRange(req.headers.range);

  if (cacheIndex.has(file) && fs.existsSync(full)) {
    stats.hit++;
    touch(file);
    return sendCachedFile(req, res, url, full, cacheIndex.get(file).size, range);
  }

  // Safari 常见的 bytes=0- 当作整片请求，才能边播边落盘；其他 Range 继续透传
  if (range && !(range.start === 0 && range.end === null)) {
    return passthroughRange(req, res, url);
  }

  const job = inflight.get(file);
  if (job) {
    stats.prefetchHit++;
    return attachSegment(job, res, url);
  }

  attachSegment(startDownload(url, file, full, null), res, url);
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
    guardUpstream(ur, res);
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
      const rw = rewritePlaylist(body, decoded, decoded);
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

/* ---------------- 图片代理的鉴权与内网隔离 ---------------- */
const SESSION_COOKIE = 'ltv_session';
let sessionSecretCache = '';

// 与 Next 侧同一套算法：hmac-sha256(过期时间, PROXY_SECRET 或 sha256(PASSWORD+salt))
function sessionSecret() {
  if (!sessionSecretCache) {
    const pw = process.env.PASSWORD || '';
    sessionSecretCache = process.env.PROXY_SECRET ||
      crypto.createHash('sha256').update(pw + ':libretv::session-salt').digest('hex');
  }
  return sessionSecretCache;
}

function hasSession(req) {
  if (!process.env.PASSWORD) return true;   // 未设置密码时不鉴权，与上游保持一致
  const raw = String(req.headers.cookie || '');
  const m = new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)').exec(raw);
  if (!m) return false;
  let token;
  try { token = decodeURIComponent(m[1]); } catch (e) { return false; }
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const exp = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const want = crypto.createHmac('sha256', sessionSecret()).update(exp).digest('hex');
  try {
    if (sig.length !== want.length) return false;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return false;
  } catch (e) { return false; }
  const n = parseInt(exp, 10);
  return Number.isFinite(n) && Date.now() < n;
}

// 图片代理只允许公网目标，避免被当成内网探针；确有需要可设 IMG_ALLOW_PRIVATE=1
const IMG_ALLOW_PRIVATE = process.env.IMG_ALLOW_PRIVATE === '1';

function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1') return true;
  if (net.isIP(h)) {
    if (h.indexOf('127.') === 0 || h === '0.0.0.0') return true;
    if (h.indexOf('10.') === 0 || h.indexOf('192.168.') === 0 || h.indexOf('169.254.') === 0) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    if (h.indexOf(':') >= 0) return true;   // IPv6 一律不放行
    return false;
  }
  return false;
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
      noteSegmentRequest(k, rec);
      return serveSegment(req, res, rec.url);
    }

    if (u.pathname === '/api/lib/stats') {
      const body = JSON.stringify({
        segCache: { hit: stats.hit, miss: stats.miss, bytes: cacheBytes, max: SEG_MAX_BYTES },
        playlists: plCache.size,
        segLinks: segMap.size,
        prefetch: {
          segs: PREFETCH_SEGS, conc: PREFETCH_CONC, active: prefetchActive,
          queued: prefetchQueue.length, started: stats.prefetchStarted, hits: stats.prefetchHit,
          minKbps: Math.round(PREFETCH_MIN_BPS / 1024), lastKbps: Math.round(lastClientSpeed / 1024)
        },
        cloud: { base: CLOUD_BASE || '(未配置)', sharecode: !!CLOUD_SHARECODE, password: !!CLOUD_PASSWORD, loggedIn: !!cloudCookie, imgViaCloud: stats.cloudImg },
        dns: {
          doh: DOH_ENABLED ? DOH_URL : '(已关闭)', hosts: rankCache.size, resolved: dohCache.size,
          ok: dnsStats.dohOk, fail: dnsStats.dohFail, picked: dnsStats.picked,
          probeFail: dnsStats.probeFail, fallback: dnsStats.fallback, banned: dnsStats.banned, last: lastPick || '-'
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    let decoded = '';
    if (u.pathname.indexOf('/api/proxy') === 0) {
      decoded = u.searchParams.get('url') || '';
    }
    if (decoded && IMG_RE.test(decoded)) {
      // 图片代理等同于对外抓取，必须带登录态，且不允许指向内网
      if (!hasSession(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end('{"error":"未登录"}');
        return;
      }
      let target = null;
      try { target = new URL(decoded); } catch (e) {}
      if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad image url');
        return;
      }
      if (!IMG_ALLOW_PRIVATE && isPrivateHost(target.hostname)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('private host not allowed');
        return;
      }
      return serveImage(req, res, decoded);
    }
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
  // 超时同样要重试：destroy() 不触发 error，否则回调永不执行、网关永远不 listen
  sock.on('timeout', function () { sock.destroy(new Error('internal probe timeout')); });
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
        ' -> next 127.0.0.1:' + INTERNAL_PORT + ' | seg cache ' + Math.round(SEG_MAX_BYTES / 1048576) + 'MB' +
        ' | prefetch ' + (PREFETCH_SEGS
          ? PREFETCH_SEGS + 'p/' + PREFETCH_CONC + 'c ≥' + Math.round(PREFETCH_MIN_BPS / 1024) + 'KB/s'
          : 'off'));
    });
    server.on('error', function (err) {
      console.error('[gateway] listen failed: ' + (err && err.message));
      process.exit(1);
    });
  });
}

module.exports = { start: start, INTERNAL_PORT: INTERNAL_PORT };
