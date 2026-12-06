/**
 * LibreTV 部署入口（云端用）
 * 作用：
 *  1) 统一注入运行环境变量（端口 / 监听地址 / 访问密码 / 默认点播源）
 *  2) 部署工具会剔除 node_modules 与部分构建目录，这里用随包的 runtime-deps.tgz 还原
 * 本地启动仍可用 run-server.bat，两者不冲突。
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = __dirname;

const PUBLIC_PORT = parseInt(process.env.PORT, 10) || 3000;
// 内部端口按对外端口派生，避免同时跑两个实例时互相串到对方的 Next
const INTERNAL_PORT = parseInt(process.env.INTERNAL_PORT, 10) || (3100 + (PUBLIC_PORT % 100));
process.env.INTERNAL_PORT = String(INTERNAL_PORT);

let gateway = null;
try {
  gateway = require('./gateway.js');
} catch (err) {
  console.error('[start] 网关模块加载失败，回退为 Next 直接对外：', err && err.message);
  gateway = null;
}

if (gateway) {
  // Next 只监听环回，对外由网关负责
  process.env.PORT = String(INTERNAL_PORT);
  process.env.HOSTNAME = '127.0.0.1';
} else {
  process.env.PORT = String(PUBLIC_PORT);
  process.env.HOSTNAME = '0.0.0.0';
}
process.env.PASSWORD = process.env.PASSWORD || '12345678';

const SOURCES = [
  { name: 'Baofeng', url: 'https://bfzy2.tv/api.php/provide/vod' },
  { name: 'Jinying', url: 'http://jyzyapi.com/provide/vod/from/jinyingm3u8' },
  { name: 'Feifan', url: 'https://api.ffzyapi.com/api.php/provide/vod' },
  { name: 'Guangsu', url: 'https://api.guangsuapi.com/api.php/provide/vod' },
  { name: 'Huya', url: 'https://www.huyaapi.com/api.php/provide/vod' },
  { name: 'Hongniu', url: 'https://www.hongniuzy2.com/api.php/provide/vod' },
  { name: 'Haohua', url: 'https://hhzyapi.com/api.php/provide/vod' },
  { name: 'Youzhi', url: 'https://api.yyzy-tv.vip/inc/apijson.php' }
];

const LIVE_SOURCES = [
  { name: 'Kimentanm', url: 'https://down.nigx.cn/raw.githubusercontent.com/Kimentanm/aptv/master/m3u/iptv.m3u', epg: 'https://epg.aptv.app/pp.xml.gz' },
  { name: 'ZongheLive', url: 'http://193.123.86.190:14888/TV/iptv.php', epg: 'https://gitee.com/taksssss/tv/raw/main/epg/112114.xml.gz' }
];

if (!process.env.DEFAULT_SOURCES) process.env.DEFAULT_SOURCES = JSON.stringify(SOURCES);
if (!process.env.DEFAULT_LIVE_SOURCES) process.env.DEFAULT_LIVE_SOURCES = JSON.stringify(LIVE_SOURCES);

const TARBALL = path.join(ROOT, 'runtime-deps.tgz');
const NEEDED = [
  path.join(ROOT, 'node_modules', 'next', 'dist', 'server', 'next.js'),
  path.join(ROOT, 'node_modules', 'react', 'index.js'),
  path.join(ROOT, '.next', 'BUILD_ID'),
  path.join(ROOT, '.next', 'server', 'app', 'index.html')
];

function missing() {
  return NEEDED.filter(function (p) { return !fs.existsSync(p); });
}

// 用 tgz 的大小+修改时间做版本戳：只要发布了新包，即使沙箱里还留着旧的 .next 也会重新解包
const STAMP_FILE = path.join(ROOT, '.next', '.runtime-stamp');
let STAMP = '';
try {
  const st = fs.statSync(TARBALL);
  STAMP = st.size + '-' + Math.round(st.mtimeMs);
} catch (e) {}

function needExtract() {
  if (missing().length) return true;
  if (!STAMP) return false;
  try {
    return fs.readFileSync(STAMP_FILE, 'utf8').trim() !== STAMP;
  } catch (e) {
    return true;
  }
}

try {
  if (needExtract() && fs.existsSync(TARBALL)) {
    console.log('[start] 运行包版本不一致，正在解包 runtime-deps.tgz …');
    execSync('tar -xzf runtime-deps.tgz', { cwd: ROOT, stdio: 'inherit' });
    try { fs.writeFileSync(STAMP_FILE, STAMP); } catch (e) {}
    console.log('[start] 解包完成，仍缺少 ' + missing().length + ' 个文件');
  }
} catch (err) {
  console.error('[start] 解包失败：', err && err.message);
}

require('./server.js');

// 对外网关：/api/seg 短链 + m3u8 改写缓存 + 分片磁盘缓存，其余透传给 Next
if (gateway) {
  gateway.start(PUBLIC_PORT, '0.0.0.0');
}
