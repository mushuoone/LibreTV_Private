/**
 * 构建产物补丁工具
 *
 * 上游 LibreTV 的 standalone 发行包不含源码，本站的增强功能以「注入层」实现，
 * 因此每次重新解压上游包后，需要跑一次本脚本把注入点写回去。
 *
 *   node tools/patch-build.js
 *
 * 幂等：已打过的位置会跳过。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = [
  'ltv-play-route.js',
  'ltv-category-filter.js',
  'ltv-library-browse.js',
  'ltv-play-metrics.js',
  'ltv-source-guard.js'
];
const VERSION = 'v=12'   // 改这些注入脚本后递增，避免浏览器缓存旧文件

function patchHtml(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    console.log('[patch] 跳过（不存在）: ' + rel);
    return;
  }
  let html = fs.readFileSync(file, 'utf8');
  let added = 0;
  for (const name of SCRIPTS) {
    if (html.indexOf(name + '?' + VERSION) >= 0) continue;
    if (html.indexOf(name) >= 0) continue;
    const tag = '<script src="/' + name + '?' + VERSION + '" defer></script>';
    if (html.indexOf('</body>') < 0) {
      console.log('[patch] 无 </body>: ' + rel);
      continue;
    }
    html = html.replace('</body>', tag + '</body>');
    added++;
  }
  if (added) {
    fs.writeFileSync(file, html, 'utf8');
    console.log('[patch] ' + rel + ' 注入 ' + added + ' 个脚本');
  } else {
    console.log('[patch] ' + rel + ' 已是最新');
  }
}

function patchChunk() {
  const dir = path.join(ROOT, '.next', 'static', 'chunks', 'app');
  if (!fs.existsSync(dir)) {
    console.log('[patch] 跳过 chunk（目录不存在）');
    return;
  }
  const files = fs.readdirSync(dir).filter((f) => /^page-.*\.js$/.test(f));
  if (!files.length) {
    console.log('[patch] 跳过 chunk（未找到 page-*.js）');
    return;
  }
  for (const f of files) {
    const file = path.join(dir, f);
    let code = fs.readFileSync(file, 'utf8');
    let changed = 0;
    for (const name of SCRIPTS) {
      if (code.indexOf(name) >= 0) continue;   // 已经加载过（含旧版无标记的注入）
      const loader = ';/*ltv-loader:' + name + '*/;(function(){try{' +
        'var n=document.getElementsByTagName("script");' +
        'for(var i=0;i<n.length;i++){if((n[i].src||"").indexOf("' + name + '")>=0)return;}' +
        'var s=document.createElement("script");s.src="/' + name + '?' + VERSION + '";s.async=true;' +
        '(document.head||document.documentElement).appendChild(s);}catch(e){}})();';
      code = code + loader;
      changed++;
    }
    if (changed) {
      fs.writeFileSync(file, code, 'utf8');
      console.log('[patch] ' + f + ' 追加 ' + changed + ' 个加载器');
    }
  }
}

patchHtml(path.join('.next', 'server', 'app', 'index.html'));
patchHtml(path.join('.next', 'server', 'app', 'watch.html'));
patchChunk();
console.log('[patch] 完成');
