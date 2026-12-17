'use strict';
/**
 * 把「下载管理 + nfo + 侧栏版界面皮肤」打进上游源码。
 *
 * 用法：node patch.js <上游源码根目录>
 *
 * 设计原则：只做「新增文件 + 定点字符串替换」。每个锚点都必须精确命中，
 * 命中失败立即抛错退出 —— 宁可构建失败，也不要产出一个半改半没改的镜像。
 *
 * 上游升级时若锚点变了，这里会明确报出是哪一个锚点没命中。
 */

const fs = require('fs');
const path = require('path');

const root = process.argv[2];
if (!root) {
  console.error('用法：node patch.js <上游源码根目录>');
  process.exit(1);
}
const ROOT = path.resolve(root);
const SELF = __dirname;

let step = 0;
function ok(msg) {
  step++;
  console.log('  [' + step + '] ' + msg);
}

/** 读文件（保留原换行）。 */
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 写文件，统一 LF，避免 Windows 上写出 CRLF 破坏 Dockerfile 续行。 */
function write(rel, text) {
  const f = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text.replace(/\r\n/g, '\n'), 'utf8');
}

/** 定点替换：锚点必须恰好出现一次。 */
function patch(rel, anchor, replacement, label) {
  const src = read(rel);
  const n = src.split(anchor).length - 1;
  if (n !== 1) {
    throw new Error('锚点未命中（或出现 ' + n + ' 次）：' + rel + ' ← ' + label);
  }
  write(rel, src.replace(anchor, replacement));
  ok('patch ' + rel + ' ← ' + label);
}

/** 复制新增文件。 */
function add(fromRel, toRel) {
  const src = path.join(SELF, fromRel);
  if (!fs.existsSync(src)) throw new Error('缺少新增文件：' + fromRel);
  write(toRel, fs.readFileSync(src, 'utf8'));
  ok('add   ' + toRel);
}

console.log('目标目录：' + ROOT);

/* ───────────── 1. 新增文件 ───────────── */
add('server/src/util/log.js', 'server/src/util/log.js');
add('server/src/service/nfo.js', 'server/src/service/nfo.js');
add('server/src/service/verify.js', 'server/src/service/verify.js');
// 覆盖上游 app-source.js：补齐「空响应换新身份重试」（桌面版能连续下载的关键机制）
add('server/src/service/app-source.js', 'server/src/service/app-source.js');
add('server/src/service/merge.js', 'server/src/service/merge.js');
add('server/src/service/watchdog.js', 'server/src/service/watchdog.js');
add('server/src/service/library.js', 'server/src/service/library.js');
add('web/dl-manager.js', 'web/dl-manager.js');
add('web/dl-manager.css', 'web/dl-manager.css');
add('web/hg-skin.css', 'web/hg-skin.css');
add('web/hg-skin.js', 'web/hg-skin.js');
add('web/hg-pages.css', 'web/hg-pages.css');
add('web/hg-pages.js', 'web/hg-pages.js');

/* ───────────── 2. download.js ───────────── */
const DL = 'server/src/service/download.js';

// 2.1 引入 nfo 模块
patch(DL,
  "const Client = require('./client');\nconst Stream = require('./stream');",
  "const Client = require('./client');\nconst Stream = require('./stream');\nconst Nfo = require('./nfo');\nconst Verify = require('./verify');",
  '引入 nfo / verify 模块');

// 2.1b 下载节流 + 全局顺序队列
patch(DL,
  "/** 下载根目录：环境变量 HONGGUO_DOWNLOAD_DIR > 配置 runtime.download.dir > 'download'。 */",
  `/**
 * 下载节流（可在「下载管理」页运行时调整，重启后回到 config.json 默认值）：
 *   sequential : 任务内按集号顺序下载（默认 true）
 *   concurrency: 非顺序模式下的同时下载集数（1-8）
 *   intervalMs : 每集之间的最小间隔（毫秒），避免上游请求过密
 * 全局同时只允许一个任务真正下载，其它任务排队，避免多部剧互相抢带宽。
 */
const LIMITS = {
  sequential: Config.bool('runtime.download.sequential', true),
  concurrency: concurrency(),
  intervalMs: Math.max(0, Math.min(Config.num('runtime.download.interval_ms', 500), 10000)),
};
let queueTail = Promise.resolve();

function settings() {
  return {
    sequential: LIMITS.sequential,
    concurrency: LIMITS.concurrency,
    interval_ms: LIMITS.intervalMs,
    parallel_tasks: 1,
  };
}

function updateSettings(p) {
  if (p === null || p === undefined) return settings();
  if (p.sequential !== undefined) {
    LIMITS.sequential = p.sequential === true || p.sequential === 1 || p.sequential === 'true';
  }
  if (p.concurrency !== undefined) {
    const n = Number(p.concurrency);
    if (!Number.isInteger(n) || n < 1 || n > 8) throw new Error('concurrency 必须是 1-8 的整数');
    LIMITS.concurrency = n;
  }
  if (p.interval_ms !== undefined) {
    const n = Number(p.interval_ms);
    if (!Number.isInteger(n) || n < 0 || n > 10000) throw new Error('interval_ms 必须是 0-10000 的整数');
    LIMITS.intervalMs = n;
  }
  Log.info('下载节流设置：' + JSON.stringify(settings()));
  return settings();
}

/** 把任务放进全局队列：同一时刻只有一个任务真正下载。 */
function enqueue(t, sel, isRetry) {
  t.status = 'queued';
  t.queuedAt = Date.now();
  queueTail = queueTail.then(async function () {
    if (t.status !== 'queued') return;   // 排队期间被取消
    t.status = 'running';
    await run(t, sel, isRetry);
  }).catch(function (e) {
    t.status = 'failed';
    t.error = errMsg(e);
    t.finishedAt = Date.now();
    Log.error('下载任务 ' + t.id + ' 异常终止：' + errMsg(e));
  });
  return queueTail;
}

/** 下载根目录：环境变量 HONGGUO_DOWNLOAD_DIR > 配置 runtime.download.dir > 'download'。 */`,
  '注入下载节流设置与全局队列');

// 2.2 任务对象补两个字段
patch(DL,
  "    status: 'running', // running | done | failed（全集失败才算 failed）\n",
  "    status: 'running', // running | done | failed（全集失败才算 failed）\n"
  + "    plan: null,        // 季目录规划（剧名/剧名 第NN季/剧名 SxxExx）\n"
  + "    seriesDir: '',     // 剧根目录：tvshow.nfo / poster.jpg\n"
  + "    s1: null,          // 第一季 {sid, meta}，tvshow.nfo 的数据源\n"
  + "    meta: null,        // 当前季 meta，season.nfo 用\n"
  + "    cancelled: false,  // 用户取消标记\n",
  '任务对象补 plan / seriesDir / s1 / meta / cancelled');

// 2.3 任务开始时写剧集级 nfo（支持下载前确认：剧名 / 季号 / 集数偏移）
patch(DL,
  "async function start(seriesId, startEp, endEp) {\n"
  + "  const sid = String(seriesId === null || seriesId === undefined ? '' : seriesId).trim();",
  "async function start(seriesId, startEp, endEp, confirm) {\n"
  + "  const sid = String(seriesId === null || seriesId === undefined ? '' : seriesId).trim();",
  'start 支持下载前确认剧名/季号/偏移');

patch(DL,
  "  const title = Json.optStr(meta === null ? null : meta.title, '');\n"
  + "  const t = createTask(sid, title === '' ? sid : title, sel);\n",
  "  const title = Json.optStr(meta === null ? null : meta.title, '');\n"
  + "  // 用户确认过的值优先：同一部剧不同季只要剧名一致就能并进同一个剧根目录\n"
  + "  const cf = confirm === null || confirm === undefined ? {} : confirm;\n"
  + "  const nameOverride = cf.title === undefined || cf.title === null ? '' : String(cf.title).trim();\n"
  + "  const seasonOverride = cf.season === undefined || cf.season === null ? '' : cf.season;\n"
  + "  let epOffset = Number(cf.offset);\n"
  + "  if (!Number.isFinite(epOffset)) epOffset = 0;\n"
  + "  epOffset = Math.max(-999, Math.min(999, Math.trunc(epOffset)));\n"
  + "  const t = createTask(sid, nameOverride === '' ? (title === '' ? sid : title) : nameOverride, sel);\n"
  + "  t.epOffset = epOffset;\n"
  + "  // 季目录：用户确认的季号 > 剧名里的第N季 > 默认第 01 季\n"
  + "  // 整部剧最大集号用来决定分集 E 的补零位数（同一部剧分批下载也一致）\n"
  + "  t.plan = Nfo.plan(meta, sid, nameOverride, seasonOverride, lastIdx);\n"
  + "  t.dir = t.plan.seasonDir;\n"
  + "  t.seriesDir = t.plan.seriesDir;\n"
  + "  t.meta = meta;\n"
  + "  // tvshow.nfo 取第一季数据；当前就是第一季时不会多发请求\n"
  + "  let s1 = null;\n"
  + "  try {\n"
  + "    s1 = await Nfo.resolveSeason1(sid, meta, t.plan);\n"
  + "  } catch (e) {\n"
  + "    Log.warn('查询第一季信息失败（' + t.title + '），tvshow.nfo 改用当前剧：' + errMsg(e));\n"
  + "    s1 = { sid: sid, meta: meta };\n"
  + "  }\n"
  + "  t.s1 = s1;\n"
  + "  // 元数据写失败只记一条 WARN，绝不能影响视频下载本身\n"
  + "  try {\n"
  + "    Nfo.writeSeriesNfo(t.seriesDir, s1.meta, s1.sid);\n"
  + "    Nfo.writeSeasonNfo(t.dir, meta, t.plan);\n"
  + "  } catch (e) {\n"
  + "    Log.warn('写入 tvshow/season.nfo 失败（' + t.title + '）：' + errMsg(e));\n"
  + "  }\n",
  '任务开始时写 tvshow.nfo / season.nfo');

// 2.4 分集文件名改成「剧名 SxxExx.mp4」，应用用户确认的集数偏移
patch(DL,
  "      const dest = path.join(t.dir, '第' + idx + '集.mp4');",
  "      const dest = path.join(t.dir, Nfo.episodeName(t.plan, idx, t.epOffset));",
  '分集文件名改 SxxExx + 集数偏移');

// 2.4a 下载后逐集解码校验：坏集当场清缓存重下，不让坏帧流到合并阶段
patch(DL,
  "      const src = await Stream.ensureDecrypted(String(ep.vid), 'best', { allowBvc2: true });\n"
  + "      const dest = path.join(t.dir, Nfo.episodeName(t.plan, idx, t.epOffset));\n"
  + "      fs.mkdirSync(t.dir, { recursive: true });\n"
  + "      const tmp = dest + '.part';\n"
  + "      fs.copyFileSync(src, tmp);\n"
  + "      fs.renameSync(tmp, dest);",
  "      const src = await Stream.ensureDecrypted(String(ep.vid), 'best', { allowBvc2: true });\n"
  + "      // ensureDecrypted 可能命中之前播过/下过的缓存成品；先校验，坏集当场清缓存重下。\n"
  + "      // verifyEpisode 内部对 VVC 等非标准编码、工具不可用会自行跳过，绝不误杀。\n"
  + "      const vr = await Verify.verifyEpisode(src, String(ep.vid));\n"
  + "      if (!vr.ok) {\n"
  + "        // 关键：必须清缓存，否则重试仍命中同一个坏文件，等于没重下。\n"
  + "        Verify.clearCache(String(ep.vid));\n"
  + "        throw new Error('逐集校验失败：' + vr.reason);\n"
  + "      }\n"
  + "      const dest = path.join(t.dir, Nfo.episodeName(t.plan, idx, t.epOffset));\n"
  + "      fs.mkdirSync(t.dir, { recursive: true });\n"
  + "      const tmp = dest + '.part';\n"
  + "      fs.copyFileSync(src, tmp);\n"
  + "      fs.renameSync(tmp, dest);",
  '下载后逐集解码校验 + 坏集清缓存重下');

// 2.5 不再写单集 nfo（只保留 tvshow.nfo / season.nfo）
patch(DL,
  "      t.done++;\n      t.files.push({ index: idx, size: fs.statSync(dest).size });\n",
  "      t.done++;\n      t.files.push({ index: idx, size: fs.statSync(dest).size });\n"
  + "      // 单集 nfo 不再生成：剧集级 tvshow.nfo / season.nfo 已在任务开始时写好。\n",
  '不再写单集 nfo');

// 2.5 worker 支持取消 + 集间隔限流 + 顺序/并发模式
patch(DL,
  "      const i = cursor++;\n      if (i >= sel.length) return;\n      await downloadOne(t, sel[i]);\n",
  "      const i = cursor++;\n      if (i >= sel.length) return;\n"
  + "      // 已取消：不再领取新集；正在跑的那几集会下完（中途强杀会留下坏文件）\n"
  + "      if (t.cancelled) return;\n"
  + "      await downloadOne(t, sel[i]);\n"
  + "      // 集间隔限流：避免连续请求把上游打限频；顺序模式下就是严格串行间隔。\n"
  + "      if (LIMITS.intervalMs > 0 && i + 1 < sel.length) {\n"
  + "        await Safeguards.sleep(LIMITS.intervalMs);\n"
  + "      }\n",
  'worker 支持取消 + 集间隔限流');

// 2.5b 顺序下载优先：只起一个 worker，严格按集号顺序
patch(DL,
  "  const n = Math.max(1, Math.min(concurrency(), sel.length));\n",
  "  // 顺序下载（默认）：1 个 worker 按集号从小到大；并发模式才用 concurrency。\n"
  + "  const n = LIMITS.sequential ? 1 : Math.max(1, Math.min(LIMITS.concurrency, sel.length));\n",
  '顺序下载 / 并发模式切换');

// 2.6 结束状态识别取消
patch(DL,
  "  t.status = t.done === 0 ? 'failed' : 'done';\n",
  "  t.status = t.cancelled ? 'cancelled' : (t.done === 0 ? 'failed' : 'done');\n",
  '结束状态识别取消');

// 2.7 快照暴露 cancelled
patch(DL,
  "  s.reused = t.reused;\n",
  "  s.reused = t.reused;\n  s.cancelled = t.cancelled;\n",
  '快照暴露 cancelled');

// 2.7b 排队的任务也算「同剧已有任务」
patch(DL,
  "    if (t.seriesId === sid && t.status === 'running') return t;",
  "    if (t.seriesId === sid && (t.status === 'running' || t.status === 'queued')) return t;",
  'runningOf 包含排队任务');

// 2.7c 新任务进全局队列，而不是直接开跑
patch(DL,
  "  run(t, sel).catch((e) => {\n"
  + "    t.status = 'failed';\n"
  + "    t.error = errMsg(e);\n"
  + "    t.finishedAt = Date.now();\n"
  + "    Log.error('下载任务 ' + t.id + ' 异常终止：' + errMsg(e));\n"
  + "  });\n"
  + "  return t;\n",
  "  enqueue(t, sel, false);\n  return t;\n",
  '新任务进入全局队列');

// 2.7d 重试也进全局队列，且排队中禁止再次重试
patch(DL,
  "  if (t.status === 'running') throw new Error('该任务正在下载中，请等待当前任务结束');",
  "  if (t.status === 'running' || t.status === 'queued') throw new Error('该任务正在下载或排队中，请等待当前任务结束');",
  '重试时拦截排队任务');

patch(DL,
  "  // 与 start 一样不 await：立即返回快照，任务在后台跑。\n"
  + "  run(t, sel, true).catch((e) => {\n"
  + "    t.status = 'failed';\n"
  + "    t.error = errMsg(e);\n"
  + "    t.finishedAt = Date.now();\n"
  + "    Log.error('下载任务 ' + t.id + ' 重试异常终止：' + errMsg(e));\n"
  + "  });\n"
  + "  return t;\n",
  "  // 与 start 一样进全局队列，立即返回快照。\n"
  + "  enqueue(t, sel, true);\n"
  + "  return t;\n",
  '重试进入全局队列');

// 2.8 追加管理函数
const MANAGE = `
/* ==================== 下载管理：任务侧 ==================== */

/** 全部任务，按开始时间倒序（新的在前）。 */
function list() {
  const out = [];
  for (const t of TASKS.values()) out.push(t);
  out.sort((a, b) => b.startedAt - a.startedAt);
  return out;
}

/**
 * 取消进行中的任务：尚未领取的集不再开始，正在跑的会下完。
 * 之所以不「立刻杀死」：强杀会留下写了一半的 mp4，反而要人工清理。
 */
function cancel(id) {
  const t = get(id);
  if (t === null) throw new Error('任务不存在或已过期');
  if (t.status !== 'running' && t.status !== 'queued') throw new Error('该任务已结束，无需取消');
  t.cancelled = true;
  if (t.status === 'queued') t.status = 'cancelled';
  Log.info('下载任务 ' + t.id + ' 已被用户取消：' + t.title);
  return t;
}

/** 从任务表移除一条记录。只删记录，不动磁盘上已下载的成品。 */
function remove(id) {
  const t = get(id);
  if (t === null) throw new Error('任务不存在或已过期');
  if (t.status === 'running' || t.status === 'queued') throw new Error('任务正在下载或排队中，请先取消');
  TASKS.delete(t.id);
  return t;
}

/* ==================== 下载管理：磁盘侧 ==================== */

/**
 * 从文件名解析集号，兼容两代命名：
 *   新：<剧名> S01E03.mp4 / .nfo
 *   旧：第3集.mp4 / .nfo（早期镜像下载的老文件仍要能管理）
 * 合并成品「<剧名> 全N集.mp4」不匹配，不会被当成分集。
 */
function episodeIndexOf(name) {
  const f = String(name === null || name === undefined ? '' : name);
  let m = /S\\d+E(\\d+)\\.mp4$/i.exec(f);
  if (m === null) m = /S\\d+E(\\d+)\\.nfo$/i.exec(f);
  if (m !== null) return Number(m[1]);
  m = /^第(\\d+)集\\.(?:mp4|nfo)$/i.exec(f);
  return m === null ? 0 : Number(m[1]);
}

/** 季目录名：<剧名> 第NN季；返回季号，不是季目录返回 0。 */
function seasonIndexOf(name) {
  const m = /^(.*) 第(\\d{1,2})季$/.exec(String(name === null || name === undefined ? '' : name));
  return m === null ? 0 : Number(m[2]);
}

/**
 * 把前端传来的目录名解析成绝对路径。
 * 接受「剧名」或「剧名/剧名 第NN季」两级；任何越界写法一律拒绝。
 */
function resolveSubDir(name) {
  const raw = String(name === null || name === undefined ? '' : name).replace(/\\\\/g, '/').replace(/\\/+$/, '');
  if (raw === '' || raw.indexOf('..') >= 0) throw new Error('目录名非法');
  const parts = raw.split('/');
  if (parts.length < 1 || parts.length > 2) throw new Error('目录名非法');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || /[\\/:*?"<>|]/.test(p)) throw new Error('目录名非法');
  }
  const root = path.resolve(downloadDir());
  const dir = path.resolve(root, ...parts);
  if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error('目录名非法');
  if (path.dirname(dir) !== root && path.dirname(path.dirname(dir)) !== root) throw new Error('目录名非法');
  return { root: root, dir: dir, parts: parts };
}

/**
 * 扫描下载目录，列出每部剧/每一季已落盘的成品。
 * 这是「已下载」的权威来源 —— 任务表在内存里，重启即丢，磁盘不会。
 *
 * 新结构按季分组（一项 = 一季），name 为「剧名/剧名 第NN季」相对路径，
 * 直接拿去合并 / 删除；旧结构（剧根目录直接放第N集.mp4）也照样列出来。
 */
function scanFiles() {
  const root = downloadDir();
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return { root: root, series: [] };
  }

  function collect(dir, label, meta) {
    let items = [];
    try {
      items = fs.readdirSync(dir);
    } catch (e) {
      return null;
    }
    const files = [];
    let total = 0;
    for (const f of items) {
      const idx = episodeIndexOf(f);
      if (idx <= 0) continue;
      let st = null;
      try {
        st = fs.statSync(path.join(dir, f));
      } catch (e) {
        continue;
      }
      if (!st.isFile()) continue;
      if (!/\\.mp4$/i.test(f)) continue;
      const nfoPath = path.join(dir, f.replace(/\\.mp4$/i, '.nfo'));
      let hasNfo = false;
      try {
        hasNfo = fs.statSync(nfoPath).isFile();
      } catch (e) {
        hasNfo = false;
      }
      // 单集 nfo 不再生成：封面统一取剧根目录 tvshow.nfo 的 <thumb>。
      // 老镜像留下的单集 nfo 若存在，仍优先用它，兼容旧文件。
      let cover = '';
      const coverXml = hasNfo ? nfoPath : path.join(meta.seriesAbs, Nfo.SERIES_FILE);
      try {
        const xml = fs.readFileSync(coverXml, 'utf8');
        const a = xml.indexOf('<thumb>');
        const b = xml.indexOf('</thumb>', a);
        if (a >= 0 && b > a) cover = xml.slice(a + 7, b).trim();
      } catch (e) { cover = ''; }
      files.push({
        index: idx,
        name: f,
        size: st.size,
        mtime: Math.floor(st.mtimeMs),
        has_nfo: hasNfo,
        cover: cover,
      });
      total += st.size;
    }
    files.sort((a, b) => a.index - b.index);
    const row = {
      name: meta.name,
      display: label,
      series: meta.series,
      season: meta.season,
      count: files.length,
      total_size: total,
      has_tvshow_nfo: fs.existsSync(path.join(meta.seriesAbs, Nfo.SERIES_FILE)),
      has_season_nfo: fs.existsSync(path.join(dir, Nfo.SEASON_FILE)),
      has_poster: fs.existsSync(path.join(meta.seriesAbs, Nfo.POSTER_FILE))
        || fs.existsSync(path.join(dir, Nfo.POSTER_FILE)),
      files: files,
    };
    return row;
  }

  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const seriesDir = path.join(root, d.name);
    let subs = [];
    try {
      subs = fs.readdirSync(seriesDir, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    let used = false;
    for (const sd of subs) {
      if (!sd.isDirectory()) continue;
      const season = seasonIndexOf(sd.name);
      if (season === 0) continue;
      const row = collect(path.join(seriesDir, sd.name), d.name + ' 第'
        + String(season).padStart(2, '0') + '季', {
        name: d.name + '/' + sd.name,
        series: d.name,
        season: season,
        seriesAbs: seriesDir,
      });
      if (row === null || (row.count === 0 && !row.has_season_nfo)) continue;
      used = true;
      out.push(row);
    }
    // 兼容旧结构：剧根目录直接放「第N集.mp4」
    if (!used) {
      const row = collect(seriesDir, d.name, {
        name: d.name, series: d.name, season: 0, seriesAbs: seriesDir,
      });
      if (row !== null && (row.count > 0 || row.has_tvshow_nfo)) out.push(row);
    }
  }
  out.sort((a, b) => a.series.localeCompare(b.series, 'zh') || a.season - b.season);
  return { root: root, series: out };
}

/**
 * 删除已下载的成品。
 *
 * @param {string} dirName 「剧名」或「剧名/剧名 第NN季」，必须落在下载根内
 * @param {number|null} index 集号；省略则删除整个目录
 */
function deleteFiles(dirName, index) {
  const info = resolveSubDir(dirName);
  const dir = info.dir;
  let st = null;
  try {
    st = fs.statSync(dir);
  } catch (e) {
    throw new Error('目录不存在');
  }
  if (!st.isDirectory()) throw new Error('不是目录');

  if (index === null || index === undefined || index === '') {
    fs.rmSync(dir, { recursive: true, force: true });
    Log.info('已删除目录：' + dirName);
    return { removed: dirName, whole: true };
  }

  const idx = Number(index);
  if (!Number.isInteger(idx) || idx <= 0) throw new Error('集号非法');
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (episodeIndexOf(f) !== idx) continue;
    if (!/\\.(?:mp4|nfo)$/i.test(f)) continue;
    try {
      fs.unlinkSync(path.join(dir, f));
      removed++;
    } catch (e) { /* 删不掉就跳过 */ }
  }
  if (removed === 0) throw new Error('该集文件不存在');
  Log.info('已删除 ' + dirName + ' 第 ' + idx + ' 集');
  return { removed: '第' + idx + '集', whole: false };
}


`;

patch(DL,
  'module.exports = {\n  start,\n  retry,\n  get,\n  snapshot,\n  MAX_RETRIES,\n};',
  MANAGE
  + 'module.exports = {\n  start,\n  retry,\n  get,\n  snapshot,\n  settings,\n  updateSettings,\n  list,\n  cancel,\n  remove,\n  scanFiles,\n  deleteFiles,\n  MAX_RETRIES,\n};',
  '追加管理函数并导出');

// 【v3.5 熔断续下】上面的定点补丁产出基线版本；这里用整文件版整体覆盖，
// 加入「上游熔断 → 整任务暂停等冷却 → 自动续下」逻辑。
// 已验证：整文件版 = 基线 + 熔断改动，其余部分逐字节一致。
// 这样从仓库构建的镜像与 NAS 热挂载的行为完全一致。
add('server/src/service/download.js', 'server/src/service/download.js');

/* ───────────── 2.9 config.js：新节流项支持环境变量 ───────────── */
patch('server/src/util/config.js',
  "  'runtime.download.concurrency': 'HONGGUO_DOWNLOAD_CONCURRENCY',",
  "  'runtime.download.concurrency': 'HONGGUO_DOWNLOAD_CONCURRENCY',\n"
  +   "  'runtime.download.sequential': 'HONGGUO_DOWNLOAD_SEQUENTIAL',\n"
  + "  'runtime.download.interval_ms': 'HONGGUO_DOWNLOAD_INTERVAL_MS',",
  '下载节流配置项支持环境变量');

// 2.9a 合并输出目录配置项支持环境变量
patch('server/src/util/config.js',
  "  'runtime.download.dir': 'HONGGUO_DOWNLOAD_DIR',",
  "  'runtime.download.dir': 'HONGGUO_DOWNLOAD_DIR',\n"
  + "  'runtime.merge.dir': 'HONGGUO_LOCAL_DIR',",
  '合并输出目录配置项支持环境变量');

// 2.9b 看门狗配置项支持环境变量
patch('server/src/util/config.js',
  "  'runtime.sweep_interval_ms': 'HG_SWEEP_INTERVAL_MS',\n};",
  "  'runtime.sweep_interval_ms': 'HG_SWEEP_INTERVAL_MS',\n"
  + "  'runtime.watchdog.enabled': 'HONGGUO_WATCHDOG_ENABLED',\n"
  + "  'runtime.watchdog.interval_s': 'HONGGUO_WATCHDOG_INTERVAL_S',\n"
  + "  'runtime.watchdog.timeout_s': 'HONGGUO_WATCHDOG_TIMEOUT_S',\n"
  + "  'runtime.watchdog.fail_limit': 'HONGGUO_WATCHDOG_FAIL_LIMIT',\n"
  + "  'runtime.watchdog.grace_s': 'HONGGUO_WATCHDOG_GRACE_S',\n};",
  '看门狗配置项支持环境变量');

/* ───────────── 2.9c launcher.js：启动后拉起看门狗子进程 ───────────── */
patch('server/src/launcher.js',
  "  await server.start(bindHost, apiPort);\n\n  // 浏览器交给启动器开：launcher.open_browser 是配置项，",
  "  await server.start(bindHost, apiPort);\n\n"
  + "  // 看门狗：独立进程探测 /health，连续失败时杀掉本进程，由 Docker 重启策略拉起。\n"
  + "  // 用 try/catch 包住：看门狗起不来也不能影响主服务。\n"
  + "  try {\n"
  + "    require('./service/watchdog').start(apiPort);\n"
  + "  } catch (e) {\n"
  + "    Log.warn('看门狗未能启动（不影响主服务）：' + (e && e.message ? e.message : e));\n"
  + "  }\n\n"
  + "  // 下载任务自动续下：进程被强杀/看门狗重启后，从 tasks.json 恢复未完成的任务。\n"
  + "  // 已落盘且校验通过的集直接跳过，坏集清缓存重下；写失败不影响主服务。\n"
  + "  try {\n"
  + "    require('./service/download').resume();\n"
  + "  } catch (e) {\n"
  + "    Log.warn('下载任务恢复失败（不影响主服务）：' + (e && e.message ? e.message : e));\n"
  + "  }\n\n"
  + "  // 浏览器交给启动器开：launcher.open_browser 是配置项，",
  '启动后拉起看门狗 + 恢复下载任务');

/* ───────────── 3. server.js ───────────── */
patch('server/src/server.js',
  "const Download = require('./service/download');",
  "const Download = require('./service/download');\nconst Merge = require('./service/merge');\nconst Library = require('./service/library');",
  '引入 merge / library 模块');

const ROUTES = `    // ---- 本机记录持久化：观看历史 / 收藏 / 拉黑 / 搜索历史 → NAS data_dir/library.json ----
    if (pathname === '/library') {
      if (method === 'GET') {
        Res.json(req, res, 200, Library.read());
        return;
      }
      if (method === 'POST') {
        const payload = await readJson(req);
        // 可整体写入（含多个 kind），也可只写一种：{kind, list}
        let out;
        if (payload && typeof payload.kind === 'string' && Object.prototype.hasOwnProperty.call(payload, 'list')) {
          out = Library.updateKind(payload.kind, payload.list);
        } else {
          out = Library.writeAll(payload);
        }
        Res.json(req, res, 200, out);
        return;
      }
      Res.fail(req, res, 405, '请用 GET 或 POST');
      return;
    }

    // ---- 下载节流：顺序 / 并发 / 集间隔（运行时生效，不写盘） ----
    if (pathname === '/download/settings') {
      if (method === 'GET') {
        Res.json(req, res, 200, Download.settings());
        return;
      }
      if (method === 'POST') {
        const payload = await readJson(req);
        let s;
        try {
          s = Download.updateSettings(payload);
        } catch (e) {
          Res.fail(req, res, 400, errText(e));
          return;
        }
        Res.json(req, res, 200, s);
        return;
      }
      Res.fail(req, res, 405, '请用 GET 或 POST');
      return;
    }

    // ---- 下载管理：任务列表 / 取消 / 移除记录 / 已下载文件 ----
    // 与 /download/task 同一套鉴权（需 api_key）。
    if (pathname === '/download/tasks') {
      if (method !== 'GET') {
        Res.fail(req, res, 405, '请用 GET');
        return;
      }
      const m = Json.obj();
      m.tasks = Download.list().map((t) => Download.snapshot(t));
      Res.json(req, res, 200, m);
      return;
    }

    if (pathname === '/download/task/cancel') {
      if (method !== 'POST') {
        Res.fail(req, res, 405, '请用 POST');
        return;
      }
      const payload = await readJson(req);
      const id = payload.id !== undefined && payload.id !== null ? String(payload.id).trim() : '';
      if (id === '') {
        Res.fail(req, res, 400, '缺少 id');
        return;
      }
      let t;
      try {
        t = Download.cancel(id);
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      sendTask(req, res, t);
      return;
    }

    if (pathname === '/download/task/remove') {
      if (method !== 'POST') {
        Res.fail(req, res, 405, '请用 POST');
        return;
      }
      const payload = await readJson(req);
      const id = payload.id !== undefined && payload.id !== null ? String(payload.id).trim() : '';
      if (id === '') {
        Res.fail(req, res, 400, '缺少 id');
        return;
      }
      let t;
      try {
        t = Download.remove(id);
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      sendTask(req, res, t);
      return;
    }

    if (pathname === '/download/files') {
      if (method !== 'GET') {
        Res.fail(req, res, 405, '请用 GET');
        return;
      }
      Res.json(req, res, 200, Download.scanFiles());
      return;
    }

    // 破坏性操作：删磁盘上的成品。前端必须二次确认。
    if (pathname === '/download/files/delete') {
      if (method !== 'POST') {
        Res.fail(req, res, 405, '请用 POST');
        return;
      }
      const payload = await readJson(req);
      const dirName = payload.dir !== undefined && payload.dir !== null ? String(payload.dir) : '';
      if (dirName === '') {
        Res.fail(req, res, 400, '缺少 dir');
        return;
      }
      let r;
      try {
        r = Download.deleteFiles(dirName, payload.index);
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      const m = Json.obj();
      m.ok = true;
      m.removed = r.removed;
      m.whole = r.whole;
      Res.json(req, res, 200, m);
      return;
    }

    // ---- 合并整包：把同一部剧已下载的分集无损拼成一个 MP4 ----
    // 合并是异步任务（整剧可能几 GB），发起后立刻返回任务，前端轮询 /download/merges。
    if (pathname === '/download/merge/probe') {
      if (method !== 'GET') {
        Res.fail(req, res, 405, '请用 GET');
        return;
      }
      Res.json(req, res, 200, await Merge.probe(q.force === '1' || q.force === 'true'));
      return;
    }

    if (pathname === '/download/merge/episodes') {
      if (method !== 'GET') {
        Res.fail(req, res, 405, '请用 GET');
        return;
      }
      const dir = q.dir !== undefined ? String(q.dir) : '';
      let info;
      try {
        info = Merge.listEpisodes(dir);
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      Res.json(req, res, 200, info);
      return;
    }

    if (pathname === '/download/merge') {
      if (method !== 'POST') {
        Res.fail(req, res, 405, '请用 POST');
        return;
      }
      const payload = await readJson(req);
      const dir = payload.dir !== undefined && payload.dir !== null ? String(payload.dir) : '';
      const indexes = Array.isArray(payload.indexes) ? payload.indexes : null;
      let t;
      try {
        t = Merge.start(dir, indexes, {
          mode: payload.mode,
          delete_after: payload.delete_after === true,
        });
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      const m = Json.obj();
      m.ok = true;
      m.task = t;
      Res.json(req, res, 202, m);
      return;
    }

    if (pathname === '/download/merge/batch') {
      if (method !== 'POST') {
        Res.fail(req, res, 405, '请用 POST');
        return;
      }
      const payload = await readJson(req);
      const dirs = Array.isArray(payload.dirs)
        ? payload.dirs.map((d) => String(d)).filter((d) => d !== '')
        : [];
      let r;
      try {
        r = Merge.startBatch(dirs, {
          mode: payload.mode,
          delete_after: payload.delete_after === true,
        });
      } catch (e) {
        Res.fail(req, res, 400, errText(e));
        return;
      }
      const m = Json.obj();
      m.ok = true;
      m.tasks = r.tasks;
      m.errors = r.errors;
      Res.json(req, res, 202, m);
      return;
    }

    if (pathname === '/download/merges') {
      if (method !== 'GET') {
        Res.fail(req, res, 405, '请用 GET');
        return;
      }
      const m = Json.obj();
      m.tasks = Merge.list();
      Res.json(req, res, 200, m);
      return;
    }

`;

patch('server/src/server.js',
  "    if (method === 'GET' && pathname === '/stats') {",
  ROUTES + "    if (method === 'GET' && pathname === '/stats') {",
  '插入下载管理路由');

// 下载前确认：/download/task 接受可选的 title / season / offset 字段
patch('server/src/server.js',
  "          t = await Download.start(sid, startEp, endEp);",
  "          const confirm = {\n"
  + "            title: payload.title === undefined || payload.title === null ? '' : String(payload.title).trim(),\n"
  + "            season: payload.season === undefined || payload.season === null ? '' : payload.season,\n"
  + "            offset: payload.offset === undefined || payload.offset === null ? 0 : payload.offset,\n"
  + "          };\n"
  + "          t = await Download.start(sid, startEp, endEp, confirm);",
  '下载任务支持确认剧名/季号/集数偏移');

/* ───────────── 4. index.html ───────────── */
patch('web/index.html',
  '<link rel="stylesheet" href="styles.css">',
  '<link rel="stylesheet" href="styles.css">\n<link rel="stylesheet" href="dl-manager.css">',
  '引入 dl-manager.css');

// 皮肤样式必须排在最后：它要覆盖上游 styles.css 的外壳与列表规则
patch('web/index.html',
  '<link rel="stylesheet" href="dl-manager.css">',
  '<link rel="stylesheet" href="dl-manager.css">\n<link rel="stylesheet" href="hg-skin.css">',
  '引入 hg-skin.css');

// hg-skin.js 必须排在 app.js 之前：app.js 的 boot() 一启动就可能调 __hgSkin.renderHome()，
// 放在后面会撞上「皮肤还没加载」的竞态。皮肤自身在 DOMContentLoaded 才动 DOM，安全。
patch('web/index.html',
  '<script src="app.js"></script>',
  '<script src="hg-skin.js"></script>\n<script src="app.js"></script>',
  '在 app.js 之前引入 hg-skin.js');

patch('web/index.html',
  '<script src="app.js"></script>',
  '<script src="app.js"></script>\n<script src="dl-manager.js"></script>',
  '引入 dl-manager.js');

// 侧栏整页：搜索与下载 / 观看记录 / 收藏与上架 / 下载管理 / 红果账号。
// 放在最后加载即可 —— 它只在用户点击侧栏时才会被调用，那时桥与皮肤都已就绪。
patch('web/index.html',
  '<script src="dl-manager.js"></script>',
  '<script src="dl-manager.js"></script>\n<script src="hg-pages.js"></script>',
  '引入 hg-pages.js');

patch('web/index.html',
  '<link rel="stylesheet" href="hg-skin.css">',
  '<link rel="stylesheet" href="hg-skin.css">\n<link rel="stylesheet" href="hg-pages.css">',
  '引入 hg-pages.css');

/* ───────────── 5. app.js（侧栏版皮肤） ───────────── */
const APP = 'web/app.js';

// 5.1 播放量格式化（卡片第二行用）
patch(APP,
  '  function cardTemplate(item) {',
  '  /** 播放量格式化：12345 → 1.2万，123456789 → 1.2亿 */\n'
  + '  function fmtCount(n) {\n'
  + '    const v = Number(n) || 0;\n'
  + "    if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\\.0$/, '') + '亿';\n"
  + "    if (v >= 10000) return (v / 10000).toFixed(1).replace(/\\.0$/, '') + '万';\n"
  + '    return String(v);\n'
  + '  }\n\n'
  + '  function cardTemplate(item) {',
  '新增 fmtCount');

// 5.2 集数胶囊改成「全N集」（对齐官方排版）
patch(APP,
  "    const eps = item.episode_cnt ? `<span class=\"eps\">${item.episode_cnt}集</span>` : '';",
  "    const eps = item.episode_cnt ? `<span class=\"eps\">全${item.episode_cnt}集</span>` : '';",
  '集数胶囊改「全N集」');

// 5.3 卡片第二行 / 第三行的数据来源
patch(APP,
  "    const tags = (item.tags || []).slice(1, 3).join(' · ');",
  "    const tags = (item.tags || []).slice(1, 3).join(' · ');\n"
  + "    // 列表接口没有「已完结 / 连载中」（只有 /episodes 的 meta 才有 status），\n"
  + "    // 这里不伪造状态，用真实热度值占同一行位置。\n"
  + "    const heat = item.play_cnt ? `热度 ${fmtCount(item.play_cnt)}` : '';\n"
  + "    // 题材行：category 形如「爱情 / 都市爱情 / 日久生情」，取前两项\n"
  + "    const cate = String(item.category || '').split('/').map((s) => s.trim())\n"
  + "      .filter(Boolean).slice(0, 2).join(' · ');",
  '卡片补 heat / cate');

// 5.4 卡片模板：剧名 → 状态行 → 题材行
patch(APP,
  "      <div class=\"tags\">${esc(tags || (item.abstract ? String(item.abstract).slice(0, 20) : ''))}</div>",
  "      ${heat ? `<div class=\"status\">${esc(heat)}</div>` : ''}\n"
  + "      <div class=\"tags\">${esc(cate || tags || (item.abstract ? String(item.abstract).slice(0, 20) : ''))}</div>",
  '卡片模板插入状态行、题材行优先');

// 5.5 首页交给皮肤渲染
patch(APP,
  "      if (tab === 'home') await loadRank('recommend', '推荐榜');",
  "      if (tab === 'home') {\n"
  + "        // 侧栏版皮肤接管「发现短剧」页；皮肤文件缺失时退回上游推荐榜\n"
  + "        if (window.__hgSkin && typeof window.__hgSkin.renderHome === 'function') {\n"
  + "          await window.__hgSkin.renderHome();\n"
  + "        } else {\n"
  + "          await loadRank('recommend', '推荐榜');\n"
  + "        }\n"
  + "      }",
  'home 分支改调皮肤');

// 5.6 切页时通知皮肤同步页头
patch(APP,
  "    state.tab = tab;\n    state.items = [];\n    document.querySelectorAll('.tab').forEach((b) => {\n      b.classList.toggle('active', b.dataset.tab === tab);\n    });",
  "    state.tab = tab;\n    state.items = [];\n    document.querySelectorAll('.tab').forEach((b) => {\n      b.classList.toggle('active', b.dataset.tab === tab);\n    });\n"
  + "    if (window.__hgSkin && typeof window.__hgSkin.onTab === 'function') {\n"
  + "      window.__hgSkin.onTab(tab);\n"
  + "    }",
  'loadTab 通知皮肤');

// 5.7 默认浅色（对齐官方网页版）
patch(APP,
  "localStorage.getItem('hg_theme') || 'dark'",
  "localStorage.getItem('hg_theme') || 'light'",
  '默认主题改浅色');

// 5.8 暴露皮肤层桥（app.js 是 IIFE 闭包，不暴露拿不到）
patch(APP,
  '  // ---------- 启动 ----------',
  '  /* ---------- 皮肤层桥：把闭包里的必要能力交给 hg-skin.js / hg-pages.js ---------- */\n'
  + '  window.__hg = {\n'
  + '    api,\n'
  + '    state,\n'
  + '    inf,\n'
  + '    cardTemplate,\n'
  + '    bindCards,\n'
  + '    setStatus,\n'
  + '    seenParam,\n'
  + '    resetPaging,\n'
  + '    fetchPageInto,\n'
  + '    // 以下供侧栏整页（搜索 / 观看记录 / 收藏 / 下载管理 / 红果账号）复用\n'
  + '    LIB,\n'
  + '    openSeries,\n'
  + '    openPlayer,\n'
  + '    toast,\n'
  + '    reportHealth,\n'
  + '    // API_BASE / API_KEY 会被重新赋值，必须用取值函数而不是快照\n'
  + '    apiBase: () => API_BASE,\n'
  + '    apiKey: () => API_KEY,\n'
  + '  };\n\n'
  + '  // ---------- 启动 ----------',
  '暴露 window.__hg');

/* 5.9 播放器内下载也必须走确认窗（原来两条路径直接提交 /download/task） */
patch(APP,
  '  function startDownload() {',
  '  async function startDownload() {',
  '播放器「开始下载」改 async 以等待确认窗');

patch(APP,
  "    $('dlGo').disabled = true;\n"
  + "    $('dlGo').textContent = '启动中…';\n"
  + "    api('/download/task', {\n"
  + "      method: 'POST',\n"
  + "      headers: { 'Content-Type': 'application/json' },\n"
  + "      body: JSON.stringify({ series_id: ctx.seriesId, start: lo, end: hi }),",
  "    // 与整页详情一致：提交前先确认剧名（不含季号）/季号/集数偏移，取消则不提交\n"
  + "    let dlConfirm = null;\n"
  + "    if (window.__hgPages && typeof window.__hgPages.askDownloadConfirm === 'function') {\n"
  + "      dlConfirm = await window.__hgPages.askDownloadConfirm(ctx.title, hi - lo + 1);\n"
  + "      if (!dlConfirm) return;\n"
  + "    }\n"
  + "    $('dlGo').disabled = true;\n"
  + "    $('dlGo').textContent = '启动中…';\n"
  + "    api('/download/task', {\n"
  + "      method: 'POST',\n"
  + "      headers: { 'Content-Type': 'application/json' },\n"
  + "      body: JSON.stringify(Object.assign({ series_id: ctx.seriesId, start: lo, end: hi }, dlConfirm || {})),",
  '播放器「开始下载」接确认窗并带上确认值');

patch(APP,
  "  $('pDlOneBtn').addEventListener('click', async () => {\n"
  + "    const ep = unsupportedEp;\n"
  + "    if (!ctx.seriesId || !ep) return;",
  "  $('pDlOneBtn').addEventListener('click', async () => {\n"
  + "    const ep = unsupportedEp;\n"
  + "    if (!ctx.seriesId || !ep) return;\n"
  + "    // 「下载本集」同样先确认，落盘命名与整页下载保持一套规则\n"
  + "    let dlConfirm = null;\n"
  + "    if (window.__hgPages && typeof window.__hgPages.askDownloadConfirm === 'function') {\n"
  + "      dlConfirm = await window.__hgPages.askDownloadConfirm(ctx.title, 1);\n"
  + "      if (!dlConfirm) return;\n"
  + "    }",
  '播放器「下载本集」接确认窗');

patch(APP,
  '        body: JSON.stringify({ series_id: ctx.seriesId, start: ep, end: ep }),',
  '        body: JSON.stringify(Object.assign({ series_id: ctx.seriesId, start: ep, end: ep }, dlConfirm || {})),',
  '播放器「下载本集」带上确认值');

console.log('全部补丁应用成功（共 ' + step + ' 处）');
