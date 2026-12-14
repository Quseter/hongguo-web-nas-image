'use strict';
/**
 * 本机记录持久化（观看历史 / 收藏 / 拉黑名单 / 搜索历史）。
 *
 * 背景：上游 app.js 把这些记录存在浏览器 localStorage（hg_history / hg_fav 等），
 * 换设备或清空浏览器数据就丢。本服务在 NAS 的 data_dir 下维护一份权威 JSON：
 *   <data_dir>/library.json  →  { history:[], fav:[], block:[], search_hist:[] }
 *
 * 前端策略（见 hg-pages.js / app.js 的 LIB 补丁）：
 *   - 启动时 GET /library 拉回 NAS 数据覆盖 localStorage（NAS 为准）；
   * - 每次写入 fire-and-forget POST /library 同步；
   * - 即使浏览器清了数据，重装后也能从 NAS 恢复。
 *
 * 落盘位置：runtime.data_dir（config.json 里是 /data，已挂载到 NAS 真实目录）。
 * 原子写：先写临时文件再 rename，避免写一半断电留下半截 JSON。
 */

const fs = require('fs');
const path = require('path');
const Config = require('../util/config');
const Log = require('../util/log');

const KINDS = ['history', 'fav', 'block', 'search_hist'];
const MAX_PER_KIND = 200;   // 与前端 LIB.MAX 对齐，防止文件无限增长
const MAX_SEARCH = 12;

function dataDir() {
  const d = Config.str('runtime.data_dir', '');
  if (!d) return path.resolve(__dirname, '..', '..', 'server'); // 留空时退回 server 目录
  return path.isAbsolute(d) ? path.resolve(d) : path.resolve(__dirname, '..', '..', '..', d);
}

function storeFile() {
  return path.join(dataDir(), 'library.json');
}

function empty() {
  return { history: [], fav: [], block: [], search_hist: [] };
}

/** 校验并截断一个数组到合法条目。 */
function sanitize(kind, arr) {
  if (!Array.isArray(arr)) return [];
  const max = kind === 'search_hist' ? MAX_SEARCH : MAX_PER_KIND;
  if (kind === 'search_hist') {
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      if (typeof x !== 'string' || !x || seen.has(x)) continue;
      seen.add(x);
      out.push(x);
      if (out.length >= max) break;
    }
    return out;
  }
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue;
    const sid = String(x.sid === null || x.sid === undefined ? '' : x.sid);
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    out.push({
      sid: sid,
      title: typeof x.title === 'string' ? x.title.slice(0, 300) : '',
      cover: typeof x.cover === 'string' ? x.cover.slice(0, 2000) : '',
      ep: Number.isFinite(Number(x.ep)) ? Number(x.ep) : 0,
      total: Number.isFinite(Number(x.total)) ? Number(x.total) : 0,
      copyright: typeof x.copyright === 'string' ? x.copyright.slice(0, 200) : '',
      at: Number.isFinite(Number(x.at)) ? Number(x.at) : 0,
    });
    if (out.length >= MAX_PER_KIND) break;
  }
  return out;
}

/** 读取整份记录；文件不存在/损坏返回空结构，不抛错。 */
function read() {
  const out = empty();
  try {
    const raw = fs.readFileSync(storeFile(), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') {
      for (const k of KINDS) out[k] = sanitize(k, j[k]);
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT') Log.warn('读取 library.json 失败，按空记录处理：' + e.message);
  }
  return out;
}

/** 写入整份记录（原子写）。 */
function writeAll(data) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const out = empty();
  const src = data && typeof data === 'object' ? data : {};
  for (const k of KINDS) out[k] = sanitize(k, src[k]);
  const file = storeFile();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
  fs.renameSync(tmp, file);
  return out;
}

/** 只更新某一类（history / fav / block / search_hist），其余保持磁盘现值。 */
function updateKind(kind, list) {
  if (KINDS.indexOf(kind) < 0) throw new Error('未知记录类型：' + kind);
  const cur = read();
  cur[kind] = sanitize(kind, list);
  return writeAll(cur);
}

module.exports = { read, writeAll, updateKind, KINDS };
