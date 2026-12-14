'use strict';
// 校验补丁锚点在当前上游源码里是否唯一命中
const fs = require('fs');
const path = require('path');

const SRC = process.argv[2] || 'E:/AI.Workspace/WorkBuddy/2026-12-07-18-28-50/hg-src/hongguo-web-1.4.0';
const app = fs.readFileSync(path.join(SRC, 'web/app.js'), 'utf8');
const server = fs.readFileSync(path.join(SRC, 'server/src/server.js'), 'utf8');
const html = fs.readFileSync(path.join(SRC, 'web/index.html'), 'utf8');
const dl = fs.readFileSync(path.join(SRC, 'server/src/service/download.js'), 'utf8');

const CHECKS = [
  ['app.js cardTemplate def', app, '  function cardTemplate(item) {'],
  ['app.js cardTemplate return', app, "    return `<article class=\"card\" data-sid=\"${esc(item.series_id)}\" data-vid=\"${esc(item.vid || '')}\">"],
  ['app.js card eps line', app, "    const eps = item.episode_cnt ? `<span class=\"eps\">${item.episode_cnt}集</span>` : '';"],
  ['app.js card tags const', app, "    const tags = (item.tags || []).slice(1, 3).join(' · ');"],
  ['app.js card tags line', app, "      <div class=\"tags\">${esc(tags || (item.abstract ? String(item.abstract).slice(0, 20) : ''))}</div>"],
  ['app.js home branch', app, "      if (tab === 'home') await loadRank('recommend', '推荐榜');"],
  ['app.js theme default', app, "localStorage.getItem('hg_theme') || 'dark'"],
  ['app.js boot anchor', app, '  // ---------- 启动 ----------'],
  ['app.js startDownload fn', app, '  function startDownload() {'],
  ['app.js startDownload submit', app, "    $('dlGo').disabled = true;\n    $('dlGo').textContent = '启动中…';\n    api('/download/task', {"],
  ['app.js download-one handler', app, "  $('pDlOneBtn').addEventListener('click', async () => {"],
  ['app.js download-one submit', app, "        body: JSON.stringify({ series_id: ctx.seriesId, start: ep, end: ep }),"],
  ['app.js loadTab head', app, "    state.tab = tab;\n    state.items = [];\n    document.querySelectorAll('.tab').forEach((b) => {\n      b.classList.toggle('active', b.dataset.tab === tab);\n    });"],
  ['download.js require', dl, "const Client = require('./client');\nconst Stream = require('./stream');"],
  ['download.js task status', dl, "    status: 'running', // running | done | failed（全集失败才算 failed）\n"],
  ['download.js task create', dl, "  const title = Json.optStr(meta === null ? null : meta.title, '');\n  const t = createTask(sid, title === '' ? sid : title, sel);\n"],
  ['download.js dest', dl, "      const dest = path.join(t.dir, '第' + idx + '集.mp4');"],
  ['download.js done', dl, "      t.done++;\n      t.files.push({ index: idx, size: fs.statSync(dest).size });\n"],
  ['download.js exports', dl, 'module.exports = {\n  start,\n  retry,\n  get,\n  snapshot,\n  MAX_RETRIES,\n};'],
  ['server.js download require', server, "const Download = require('./service/download');"],
  ['server.js stats route', server, "    if (method === 'GET' && pathname === '/stats') {"],
  ['index.html stylesheet', html, '<link rel="stylesheet" href="styles.css">'],
  ['index.html app.js', html, '<script src="app.js"></script>'],
];

let bad = 0;
for (const [name, src, anchor] of CHECKS) {
  const n = src.split(anchor).length - 1;
  if (n !== 1) { bad++; console.log('✗ ' + name + ' → 命中 ' + n + ' 次'); }
  else console.log('✓ ' + name);
}
console.log(bad === 0 ? '\n全部锚点唯一命中' : '\n有 ' + bad + ' 个锚点不可用');
process.exit(bad === 0 ? 0 : 1);
