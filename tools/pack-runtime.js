/**
 * 打包云端运行依赖：runtime-deps.tgz = node_modules + .next
 *
 * 发布工具上传项目时会剔除 node_modules（以及部分构建目录），
 * 而本项目的「源码」就是上游的 standalone 产物，因此需要把运行依赖单独打成一个包，
 * 由 start.js 在启动时检测版本戳并解包还原。
 *
 *   node tools/pack-runtime.js
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'runtime-deps.tgz');

for (const dir of ['node_modules', '.next']) {
  if (!fs.existsSync(path.join(ROOT, dir))) {
    console.error('[pack] 缺少 ' + dir + '，请先解压上游 standalone 包并执行 tools/patch-build.js');
    process.exit(1);
  }
}

if (fs.existsSync(OUT)) fs.unlinkSync(OUT);

execFileSync('tar', ['-czf', 'runtime-deps.tgz', 'node_modules', '.next'], {
  cwd: ROOT,
  stdio: 'inherit'
});

const st = fs.statSync(OUT);
console.log('[pack] 生成 runtime-deps.tgz：' + (st.size / 1048576).toFixed(1) + ' MB');
