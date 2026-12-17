'use strict';
/**
 * 剧集批量下载：把选定的集数范围下载并解密为 mp4，
 * 按 <下载根>/<剧名>/第N集.mp4 落盘。
 *
 * 本服务不重复实现下载/解密：统一复用 Stream.ensureDecrypted
 * （取直链 -> 下载密文 -> spade 解密 -> 减壳 -> 缓存），
 * 这里只负责四件事：
 *   1) 任务管理：一个剧同时只跑一个任务，任务表供 /download/task 查询进度；
 *   2) 目录规划：download/<剧名>/第N集.mp4（剧名做文件名安全化）；
 *   3) 失败重试：每集最多尝试 MAX_ATTEMPTS 次（含首次）；
 *   4) 日志：单集成功不输出（批量下载时量太大）；只有每集最终失败
 *      （MAX_ATTEMPTS 次均未成功）与任务结束时各输出一行，便于对照排查。
 *   5) 任务持久化：任务表写到 <data_dir>/tasks.json（与 library.json 同目录），
 *      每次状态/进度变化原子落盘；进程启动 resume() 时自动续下未完成任务，
 *      已存在且校验通过的集直接跳过，坏集清缓存重下。
 *
 * 同步/异步：凡触网或文件 IO 的入口都是 async；路径计算保持同步。
 */

const fs = require('fs');
const path = require('path');

const Config = require('../util/config');
const Log = require('../util/log');
const Json = require('../util/json');
const Safeguards = require('../core/safeguards');
const { errMsg } = require('../util/common');
const Client = require('./client');
const Stream = require('./stream');
const Guard = require('./upstream-guard');
const Nfo = require('./nfo');
const Verify = require('./verify');

/** 仓库根目录（本文件位于 <root>/server/src/service）。 */
const ROOT = path.resolve(__dirname, '..', '..', '..');

/** 每集最多尝试次数（含首次），即失败后额外重试 2 次。 */
const MAX_ATTEMPTS = 3;

/** 同一集两次尝试之间的间隔（毫秒），给瞬时故障一个恢复窗口。 */
const RETRY_DELAY_MS = 800;

/** 同一集最多允许用户手动重试几次（每次重试内部仍按 MAX_ATTEMPTS 尝试）。 */
const MAX_RETRIES = 3;

/* ===== 上游熔断协作 =====
 * 底层 upstream-guard 在连续空响应后会进入冷却（30s/60s/120s…上限 5 分钟），
 * 冷却期内所有取流请求直接快速失败。旧逻辑把这当成「单集坏了」：每集白试
 * 3 次就记失败跳过，一次熔断能刷出几十个失败集，还要手动重试。
 * 现在改为：识别到熔断类错误 -> 整任务暂停等冷却 -> 冷却结束自动续下当前集，
 * 不消耗该集的重试次数、不记失败。
 */
/** 单集最多等几轮冷却，防止上游长时间不恢复时无限挂起（约 17.5 分钟）。 */
const MAX_CIRCUIT_WAITS_PER_EP = 6;
/** 整个任务累计熔断等待上限（30 分钟）；超时停止领新集，避免挂机一整晚。 */
const MAX_TASK_CIRCUIT_WAIT_MS = 30 * 60 * 1000;
/** 等待时分段 sleep，便于用户点「取消任务」后立刻停下。 */
const CIRCUIT_TICK_MS = 1000;
/** 熔断态下的节流日志：同一分钟内最多一条，避免刷屏。 */
let circuitLogAt = 0;

/** 同时下载的集数上限。解密是 CPU 密集操作，并发过高会拖慢播放主链路。 */
function concurrency() {
  const n = Config.num('runtime.download.concurrency', 2);
  return Math.max(1, Math.min(n, 8));
}

/**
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
  // 记住本轮选集：重启续下时用它重建下载列表（只要 index/vid，downloadOne 够用）
  t.sel = (sel || []).map((e) => ({
    index: Number(e === null || e === undefined ? 0 : e.index) || 0,
    vid: String((e && e.vid) === null || (e && e.vid) === undefined ? '' : e.vid),
  }));
  saveTasks();
  queueTail = queueTail.then(async function () {
    if (t.status !== 'queued') return;   // 排队期间被取消
    t.status = 'running';
    saveTasks();
    await run(t, sel, isRetry);
  }).catch(function (e) {
    t.status = 'failed';
    t.error = errMsg(e);
    t.finishedAt = Date.now();
    saveTasks();
    Log.error('下载任务 ' + t.id + ' 异常终止：' + errMsg(e));
  });
  return queueTail;
}

/** 下载根目录：环境变量 HONGGUO_DOWNLOAD_DIR > 配置 runtime.download.dir > 'download'。 */
function downloadDir() {
  const d = Config.str('runtime.download.dir', 'download');
  return path.isAbsolute(d) ? path.resolve(d) : path.resolve(ROOT, d);
}

/**
 * 任务表：id -> task。内存为权威运行态，同时原子落盘到 <data_dir>/tasks.json。
 * 进程重启后 resume() 读回未完成任务自动续下；已落盘的成品始终在下载目录，
 * 任务记录丢失不再等于「下载进度消失」。为防无限增长，只保留最近 TASK_KEEP
 * 个任务，超出时淘汰最旧的已结束任务。
 */
const TASKS = new Map();
const TASK_KEEP = 50;
let taskSeq = 0;

/* ==================== 任务持久化：tasks.json ====================
 * 与 library.js 同一套约定：落在 runtime.data_dir（config.json 里是 /data，
 * 已挂载到 NAS 真实目录）。原子写：先写 .tmp 再 rename，断电不会留半截 JSON。
 * 每次状态/进度变化都调用 saveTasks()，写失败只 WARN，绝不影响下载主流程。
 */
function dataDir() {
  const d = Config.str('runtime.data_dir', '');
  if (!d) return path.resolve(__dirname, '..', '..', 'server');
  return path.isAbsolute(d) ? path.resolve(d) : path.resolve(__dirname, '..', '..', '..', d);
}
function tasksFile() { return path.join(dataDir(), 'tasks.json'); }

/** 序列化单条任务：Map（retried）转普通对象，plan/meta 等直接保留。 */
function serializeTask(t) {
  const o = {
    id: t.id, seriesId: t.seriesId, title: t.title, dir: t.dir,
    total: t.total, done: t.done, files: t.files, failed: t.failed,
    retried: [], status: t.status, error: t.error, reused: !!t.reused,
    startedAt: t.startedAt, finishedAt: t.finishedAt,
    epOffset: t.epOffset, plan: t.plan, seriesDir: t.seriesDir,
    meta: t.meta, s1: t.s1,
    circuitWaitMs: t.circuitWaitMs || 0, circuitStop: !!t.circuitStop,
    // 续跑用的选集：重启后从这些 index/vid 重建 sel，不再请求上游剧集列表
    sel: (t.sel || []).map((e) => ({ index: Number(e.index) || 0, vid: String(e.vid === null || e.vid === undefined ? '' : e.vid) })),
  };
  if (t.retried instanceof Map) {
    for (const [k, v] of t.retried.entries()) o.retried.push([Number(k), Number(v) || 0]);
  }
  return o;
}

/** 保存整个任务表（同步原子写；序列化失败也不抛）。 */
function saveTasks() {
  const file = tasksFile();
  const tmp = file + '.tmp';
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const arr = [];
    for (const t of TASKS.values()) arr.push(serializeTask(t));
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, savedAt: Date.now(), tasks: arr }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    // 写盘失败（如只读挂载）只警告，下载继续在内存里跑
    Log.warn('保存任务表失败（不影响下载）：' + errMsg(e));
  }
}

/** 从 tasks.json 恢复任务表；文件不存在/损坏返回 0，不抛错。 */
function loadTasks() {
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
  } catch (e) {
    if (e && e.code !== 'ENOENT') Log.warn('读取 tasks.json 失败，按空任务处理：' + e.message);
    return 0;
  }
  const arr = (j && Array.isArray(j.tasks)) ? j.tasks : [];
  let n = 0;
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id === null || raw.id === undefined ? '' : raw.id);
    if (!id) continue;
    const t = {
      id: id,
      seriesId: String(raw.seriesId === null || raw.seriesId === undefined ? '' : raw.seriesId),
      title: String(raw.title === null || raw.title === undefined ? '' : raw.title),
      dir: String(raw.dir === null || raw.dir === undefined ? '' : raw.dir),
      total: Number(raw.total) || 0, done: Number(raw.done) || 0,
      files: Array.isArray(raw.files) ? raw.files : [],
      failed: Array.isArray(raw.failed) ? raw.failed : [],
      retried: new Map(),
      // 断电时被中断的任务：落盘时还是 running/queued，恢复后统一标为 interrupted，
      // 由 resume() 决定是否续跑（completed 的任务原样保留作历史）。
      status: (raw.status === 'running' || raw.status === 'queued') ? 'interrupted' : String(raw.status || 'failed'),
      error: raw.error === null || raw.error === undefined ? '' : String(raw.error),
      reused: !!raw.reused, startedAt: Number(raw.startedAt) || Date.now(),
      finishedAt: Number(raw.finishedAt) || 0,
      epOffset: Number(raw.epOffset) || 0,
      plan: (raw.plan && typeof raw.plan === 'object') ? raw.plan : null,
      seriesDir: String(raw.seriesDir === null || raw.seriesDir === undefined ? '' : raw.seriesDir),
      meta: (raw.meta && typeof raw.meta === 'object') ? raw.meta : null,
      s1: (raw.s1 && typeof raw.s1 === 'object') ? raw.s1 : null,
      circuitWaitMs: Number(raw.circuitWaitMs) || 0,
      circuitStop: !!raw.circuitStop,
      sel: Array.isArray(raw.sel) ? raw.sel.map((e) => ({
        index: Number(e && e.index) || 0,
        vid: String((e && e.vid) === null || (e && e.vid) === undefined ? '' : (e && e.vid)),
      })) : [],
    };
    if (Array.isArray(raw.retried)) {
      for (const kv of raw.retried) {
        if (Array.isArray(kv) && kv.length >= 2) t.retried.set(Number(kv[0]), Number(kv[1]) || 0);
      }
    }
    TASKS.set(id, t);
    // 任务 id 形如 dl_<timestamp>_<rand>，数字部分参与排序
    const m = /(\d+)/.exec(id);
    if (m !== null) taskSeq = Math.max(taskSeq, Number(m[1]) || 0);
    n++;
  }
  return n;
}

/**
 * 进程启动后调用：恢复未完成任务并自动续下。
 * 对每条 interrupted 任务，重建选集对象后走 enqueue()（进全局串行队列），
 * downloadOne 内部按已落盘文件跳过完成集，坏集由 verify.js 清缓存重下。
 * @returns {{loaded:number, resumed:number}}
 */
let didResume = false;
let resumeResult = { loaded: 0, resumed: 0 };

function resume() {
  // 幂等：新镜像的 launcher.js 会显式调用一次，模块加载的自动触发又会调一次。
  // 同一进程只真正恢复一次，避免把同一任务 enqueue 两遍。
  if (didResume) return resumeResult;
  didResume = true;
  const loaded = loadTasks();
  const pending = [];
  for (const t of TASKS.values()) {
    if (t.status === 'interrupted') pending.push(t);
  }
  if (loaded > 0) Log.info('已从 tasks.json 恢复 ' + loaded + ' 条任务记录');
  if (pending.length === 0) {
    resumeResult = { loaded: loaded, resumed: 0 };
    return resumeResult;
  }

  Log.info('检测到 ' + pending.length + ' 条中断任务，尝试自动断点续下');
  let resumed = 0;
  for (const t of pending) {
    // sel 在落盘时已是精简的 {index, vid}，downloadOne 只需要这两个字段
    const sel = (t.sel || []).map((e) => ({ index: e.index, vid: e.vid }));
    if (!t.plan || !t.dir || sel.length === 0) {
      // 老版本任务没存选集/目录：无法重建，标记失败让用户看到后手动重新提交
      t.status = 'failed';
      t.finishedAt = Date.now();
      t.error = '任务记录缺少续下信息（旧版本格式），请重新提交下载';
      Log.warn('任务 ' + t.id + ' 无法自动续下：缺少选集/目录信息');
      continue;
    }
    // 重置熔断态：新进程里 Guard 是干净的，旧任务的等待计数要清零
    t.circuitWaitMs = 0;
    t.circuitStop = false;
    t.cancelled = false;
    enqueue(t, sel, false);
    resumed++;
  }
  saveTasks();
  resumeResult = { loaded: loaded, resumed: resumed };
  return resumeResult;
}

/**
 * 模块加载时的自动恢复：兼容极空间热挂载场景 —— 容器里的 launcher.js 是旧镜像
 * 烘焙的，没有 resume 启动钩子，只热挂载了本文件。这里在模块首次被 require 后
 * 用 setImmediate 延后触发一次 resume()，确保 server.js require 本模块即生效，
 * 无需重建镜像 / 改 compose。新镜像的 launcher.js 会显式调 resume()，靠 didResume
 * 幂等去重；测试通过设置 HONGGUO_NO_AUTO_RESUME=1 关闭自动触发。
 */
if (!/^(1|true|yes)$/i.test(String(process.env.HONGGUO_NO_AUTO_RESUME || ''))) {
  setImmediate(function () {
    try { resume(); } catch (e) { Log.warn('自动恢复下载任务失败：' + errMsg(e)); }
  });
}

/**
 * 剧名 -> 文件夹名。
 * 直接复用 Client.sanitize（替换 \\/:*?"<>| 并截断 60 字），
 * 再剥掉首尾的点与空格 —— Windows 下 "abc." / "abc " 不是合法目录名。
 * 全被剥掉时退回 series_id，保证目录名非空。
 */
function seriesDirName(title, seriesId) {
  let name = Client.sanitize(title === '' ? seriesId : title).replace(/^[. ]+|[. ]+$/g, '');
  if (name === '') name = Client.sanitize(seriesId);
  if (name === '') name = '未命名';
  return name;
}

/** 新建任务并登记到任务表（此时尚未开始执行）。 */
function createTask(seriesId, title, sel) {
  const t = {
    id: 'dl_' + Date.now().toString(36) + '_' + (++taskSeq),
    seriesId: String(seriesId),
    title: title,
    dir: path.join(downloadDir(), seriesDirName(title, seriesId)),
    total: sel.length,
    done: 0,
    files: [],   // 成功项 {index, size}
    failed: [],  // 失败项 {index, vid, error}
        retried: new Map(), // 集号 -> 用户手动重试次数
    status: 'running', // running | done | failed（全集失败才算 failed）
    plan: null,        // 季目录规划（剧名/剧名 第NN季/剧名 SxxExx）
    seriesDir: '',     // 剧根目录：tvshow.nfo / poster.jpg
    s1: null,          // 第一季 {sid, meta}，tvshow.nfo 的数据源
    meta: null,        // 当前季 meta，season.nfo 用
    cancelled: false,  // 用户取消标记
    error: null,
    reused: false,     // 是否复用了同剧已在跑的任务
    startedAt: Date.now(),
    finishedAt: 0,
  };
  pruneTasks();
  TASKS.set(t.id, t);
  return t;
}

/** 淘汰最旧的已结束任务，把任务表控制在 TASK_KEEP 以内。 */
function pruneTasks() {
  if (TASKS.size < TASK_KEEP) return;
  const finished = [];
  for (const t of TASKS.values()) {
    if (t.status !== 'running') finished.push(t);
  }
  finished.sort((a, b) => a.finishedAt - b.finishedAt);
  let i = 0;
  while (TASKS.size >= TASK_KEEP && i < finished.length) {
    TASKS.delete(finished[i].id);
    i++;
  }
}

/** 该剧是否已有进行中的任务；有则返回该任务（供复用），否则 null。 */
function runningOf(seriesId) {
  const sid = String(seriesId);
  for (const t of TASKS.values()) {
    if (t.seriesId === sid && (t.status === 'running' || t.status === 'queued')) return t;
  }
  return null;
}

/** 按 id 取任务；不存在（或已被淘汰）返回 null。 */
function get(id) {
  const t = TASKS.get(String(id));
  return t === undefined ? null : t;
}

/** 任务快照：只暴露前端/调用方需要的字段，不含内部状态。 */
function snapshot(t) {
  const s = Json.obj();
  s.id = t.id;
  s.series_id = t.seriesId;
  s.title = t.title;
  s.dir = t.dir;
  s.total = t.total;
  s.done = t.done;
  s.failed = t.failed.map((f) => {
    const o = Json.obj();
    o.index = f.index;
    o.error = f.error;
      o.retries = t.retried.get(f.index) || 0;
    return o;
  });
    s.max_retries = MAX_RETRIES;
  s.status = t.status;
  s.error = t.error;
  s.reused = t.reused;
  s.cancelled = t.cancelled;
  s.started_at = t.startedAt;
  s.finished_at = t.finishedAt;
  return s;
}

/**
 * 启动下载任务（立即返回，任务在后台执行）。
 *
 * @param {string} seriesId 剧集 series_id
 * @param {number|null} startEp 起始集号（含）；null 表示第一集
 * @param {number|null} endEp 结束集号（含）；null 表示最后一集
 * @returns {Promise<object>} 任务快照；同剧已有任务在跑时返回那个任务（reused=true）
 * @throws {Error} 取不到剧集 / 范围内没有剧集时抛出（路由层转 400）
 */
async function start(seriesId, startEp, endEp, confirm) {
  const sid = String(seriesId === null || seriesId === undefined ? '' : seriesId).trim();
  if (sid === '') throw new Error('series_id 不能为空');

  // 同一剧只允许一个进行中的任务：两次任务的范围可能重叠，同时写同一目录
  // 会互相覆盖。直接复用旧任务，前端的进度视图也随之延续。
  const running = runningOf(sid);
  if (running !== null) {
    running.reused = true;
    Log.info('下载任务 ' + running.id + ' 已在进行中（' + running.done + '/' + running.total
      + '），复用该任务：' + running.title);
    return running;
  }

  const detail = await Client.getEpisodes(sid);
  const meta = Json.optObj(detail === null || detail === undefined ? null : detail.meta);
  const epsAll = Json.optArr(detail === null || detail === undefined ? null : detail.episodes);
  if (epsAll.length === 0) throw new Error('该剧暂无剧集');

  const eps = [];
  for (const eObj of epsAll) {
    const e = Json.optObj(eObj);
    if (e !== null) eps.push(e);
  }
  const firstIdx = Number(eps[0].index) || 1;
  const lastIdx = Number(eps[eps.length - 1].index) || eps.length;
  const lo = (startEp === null || startEp === undefined) ? firstIdx : startEp;
  const hi = (endEp === null || endEp === undefined) ? lastIdx : endEp;
  const sel = eps.filter((e) => Number(e.index) >= lo && Number(e.index) <= hi);
  if (sel.length === 0) {
    throw new Error('第 ' + lo + '-' + hi + ' 集范围内没有剧集（本剧集号为 '
      + firstIdx + '-' + lastIdx + '）');
  }

  const title = Json.optStr(meta === null ? null : meta.title, '');
  // 用户确认过的值优先：同一部剧不同季只要剧名一致就能并进同一个剧根目录
  const cf = confirm === null || confirm === undefined ? {} : confirm;
  const nameOverride = cf.title === undefined || cf.title === null ? '' : String(cf.title).trim();
  const seasonOverride = cf.season === undefined || cf.season === null ? '' : cf.season;
  let epOffset = Number(cf.offset);
  if (!Number.isFinite(epOffset)) epOffset = 0;
  epOffset = Math.max(-999, Math.min(999, Math.trunc(epOffset)));
  const t = createTask(sid, nameOverride === '' ? (title === '' ? sid : title) : nameOverride, sel);
  t.epOffset = epOffset;
  // 季目录：用户确认的季号 > 剧名里的第N季 > 默认第 01 季
  // 整部剧最大集号用来决定分集 E 的补零位数（同一部剧分批下载也一致）
  t.plan = Nfo.plan(meta, sid, nameOverride, seasonOverride, lastIdx);
  t.dir = t.plan.seasonDir;
  t.seriesDir = t.plan.seriesDir;
  t.meta = meta;
  // tvshow.nfo 取第一季数据；当前就是第一季时不会多发请求
  let s1 = null;
  try {
    s1 = await Nfo.resolveSeason1(sid, meta, t.plan);
  } catch (e) {
    Log.warn('查询第一季信息失败（' + t.title + '），tvshow.nfo 改用当前剧：' + errMsg(e));
    s1 = { sid: sid, meta: meta };
  }
  t.s1 = s1;
  // 元数据写失败只记一条 WARN，绝不能影响视频下载本身
  try {
    Nfo.writeSeriesNfo(t.seriesDir, s1.meta, s1.sid);
    Nfo.writeSeasonNfo(t.dir, meta, t.plan);
  } catch (e) {
    Log.warn('写入 tvshow/season.nfo 失败（' + t.title + '）：' + errMsg(e));
  }
  Log.info('下载任务 ' + t.id + ' 开始：' + t.title + ' 第 ' + lo + '-' + hi
    + ' 集（共 ' + t.total + ' 集）');

  // 故意不 await：让任务在后台跑，HTTP 请求立即返回。
  // run 内部已兜住所有异常（逐集 try + 总体 catch），这里再包一层是
  // 防止 pruneTasks/日志 itself 出意外时产生未处理的 rejection。
  enqueue(t, sel, false);
  return t;
}

/** 是否属于「上游整体拒流」类错误：空响应 / 熔断冷却中。 */
function isCircuitError(e) {
  if (e === null || e === undefined) return false;
  return e.code === 'PLAYBACK_EMPTY_RESPONSE' || e.code === 'PLAYBACK_CIRCUIT_OPEN';
}

/** 当前熔断剩余冷却毫秒数；未熔断返回 0。读取不到状态按 0 处理，由调用方兜底等待。 */
function circuitLeftMs() {
  let st = null;
  try { st = Guard.state(); } catch (e) { return 0; }
  if (st === null || st === undefined) return 0;
  const until = Number(st.openUntil) || 0;
  if (st.open !== true && until <= Date.now()) return 0;
  return Math.max(0, until - Date.now());
}

/** 熔断暂停日志节流：同类信息一分钟内只打一条，避免几十集刷屏。 */
function circuitWarn(msg) {
  const now = Date.now();
  if (circuitLogAt === 0 || now - circuitLogAt >= 60000) {
    Log.warn(msg);
    circuitLogAt = now;
  }
}

/**
 * 熔断期间整任务暂停等待：分段 sleep，用户点「取消任务」可立即中断。
 * @returns {number} 实际等待的毫秒数（供任务级累计上限使用）
 */
async function waitOutCircuit(t) {
  const start = Date.now();
  const left = circuitLeftMs();
  // 多等 1 秒让半开探测错峰；读不到熔断状态时兜底等 30 秒
  const waitMs = left > 0 ? left + 1000 : 30000;
  circuitWarn('上游取流熔断，下载任务 ' + t.id + ' 暂停等待约 '
    + Math.round(waitMs / 1000) + ' 秒，冷却后自动续下（当前集不记为失败）');
  const deadline = start + waitMs;
  while (Date.now() < deadline) {
    if (t.cancelled) break;
    await Safeguards.sleep(Math.min(CIRCUIT_TICK_MS, deadline - Date.now()));
  }
  return Date.now() - start;
}

/**
 * 下载单集：最多 MAX_ATTEMPTS 次尝试。
 * 成功 -> 复制成品到 第N集.mp4（先写 .part 再改名，不留半成品），**不打印日志**
 *         （批量下载时每集一行会淹没控制台，进度由 /download/task 查询）；
 * 全部失败 -> 记入 task.failed 并输出一行 WARN。
 *
 * @returns {Promise<boolean>} 是否成功
 */
/** 累计等待冷却；超过任务级上限就标记 circuitStop，后续集不再领取。 */
async function pauseForCircuit(t) {
  t.circuitWaitMs = (t.circuitWaitMs || 0) + await waitOutCircuit(t);
  if (t.circuitWaitMs >= MAX_TASK_CIRCUIT_WAIT_MS) {
    t.circuitStop = true;
    circuitWarn('下载任务 ' + t.id + ' 因上游熔断累计等待超过 '
      + Math.round(MAX_TASK_CIRCUIT_WAIT_MS / 60000) + ' 分钟，停止领取后续集；已下好的文件不受影响');
  }
}

async function downloadOne(t, ep) {
  const idx = Number(ep.index) || 0;
  const label = t.title + ' 第 ' + idx + ' 集';
  let lastErr = null;
  let attempt = 0;   // 真正的取流尝试次数（熔断等待不消耗）
  let epWaits = 0;   // 本集因熔断等待的轮数

  // ===== 断点续下：目标文件已落盘就先验再跳，不重复请求上游 =====
  // 进程被强杀时已经 copy/rename 完成的集，重启后走这里直接计入完成；
  // 文件损坏（留下半截/坏帧）的集则清缓存 + 删掉成品，落到下面的正常下载重来。
  // 注意：校验只在文件已存在时做，首次下载不受影响。
  const dest0 = path.join(t.dir, Nfo.episodeName(t.plan, idx, t.epOffset));
  if (fs.existsSync(dest0)) {
    try {
      const st0 = fs.statSync(dest0);
      if (st0.isFile() && st0.size > 0) {
        const vr0 = await Verify.verifyEpisode(dest0, String(ep.vid));
        if (vr0.ok) {
          t.done++;
          t.files.push({ index: idx, size: st0.size });
          saveTasks();
          return true;
        }
        // 已落盘但坏：清缓存避免 ensureDecrypted 命中同一个坏文件，并删除成品重下
        Verify.clearCache(String(ep.vid));
        try { fs.unlinkSync(dest0); } catch (e2) { /* 删不掉就交给覆盖写 */ }
        Log.warn('断点续下发现坏文件，清除后重下 ' + label + '：' + vr0.reason);
      }
    } catch (e0) {
      // 校验过程异常（如 ffprobe 不可用）：交给正常流程，不因这里卡住
    }
  }

  // 用 while 而非 for：熔断期间不能白耗 MAX_ATTEMPTS 次重试
  while (attempt < MAX_ATTEMPTS) {
    if (t.cancelled || t.circuitStop) return false;

    // 进集时已在熔断冷却中（其它集/播放预热触发的）：先等冷却再试，别立刻判失败
    if (circuitLeftMs() > 0) {
      if (epWaits >= MAX_CIRCUIT_WAITS_PER_EP) break;
      epWaits++;
      await pauseForCircuit(t);
      continue;
    }

    attempt++;
    try {
      // ensureDecrypted 自带同集并发去重与磁盘缓存：播过的一集会直接命中，
      // 复制即可，不必重新下载解密。
      // allowBvc2：下载与在线播放的诉求不同 —— 浏览器解不了的 ByteVC2
      // 片源照样要能存到本地，否则「只有新编码」的剧会整批失败。
      const src = await Stream.ensureDecrypted(String(ep.vid), 'best', { allowBvc2: true });
      // ensureDecrypted 可能命中之前播过/下过的缓存成品；先校验，坏集当场清缓存重下。
      // verifyEpisode 内部对 VVC 等非标准编码、工具不可用会自行跳过，绝不误杀。
      const vr = await Verify.verifyEpisode(src, String(ep.vid));
      if (!vr.ok) {
        // 关键：必须清缓存，否则重试仍命中同一个坏文件，等于没重下。
        Verify.clearCache(String(ep.vid));
        throw new Error('逐集校验失败：' + vr.reason);
      }
      const dest = path.join(t.dir, Nfo.episodeName(t.plan, idx, t.epOffset));
      fs.mkdirSync(t.dir, { recursive: true });
      const tmp = dest + '.part';
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
      t.done++;
      t.files.push({ index: idx, size: fs.statSync(dest).size });
      // 每集成功后落盘：强杀/看门狗重启时进度不丢，重启后从断点续下
      saveTasks();
      // 单集 nfo 不再生成：剧集级 tvshow.nfo / season.nfo 已在任务开始时写好。
      return true;
    } catch (e) {
      lastErr = e;
      if (isCircuitError(e)) {
        // 上游熔断/空响应：等冷却后重试当前集，不消耗重试次数、不记失败。
        // attempt 已在try前自增，这里回退，否则熔断仍会白耗 MAX_ATTEMPTS 次。
        attempt--;
        if (epWaits >= MAX_CIRCUIT_WAITS_PER_EP) break;
        epWaits++;
        await pauseForCircuit(t);
        continue;
      }
      // 非熔断失败：沿用原有间隔重试
      if (attempt < MAX_ATTEMPTS) await Safeguards.sleep(RETRY_DELAY_MS);
    }
  }
  t.failed.push({
    index: idx,
    vid: String(ep.vid),
    error: t.circuitStop ? '上游熔断，未能下载' : errMsg(lastErr),
  });
  saveTasks();
  // 熔断超时导致的跳过不逐集刷屏，任务结束时统一汇总一行
  if (!t.circuitStop) {
    Log.warn('下载失败 ' + label + '：已尝试 ' + MAX_ATTEMPTS + ' 次仍不成功（'
      + errMsg(lastErr) + '），跳过该集');
  }
  return false;
}

/**
 * 任务执行体：有界并发地逐集下载，全部结束后收尾。
 * 单集异常已在 downloadOne 内消化，这里只可能被队列本身的问题打断。
 *
 * @param {object} t 任务
 * @param {object[]} sel 本次要下载的剧集
 * @param {boolean} [isRetry] 是否为失败重试（影响结束日志文案）
 */
async function run(t, sel, isRetry) {
  const t0 = Date.now();
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= sel.length) return;
      // 已取消：不再领取新集；正在跑的那几集会下完（中途强杀会留下坏文件）
      if (t.cancelled) return;
      // 上游熔断累计等待超时：停止领取后续集，已下好的文件不受影响
      if (t.circuitStop) return;
      await downloadOne(t, sel[i]);
      // 集间隔限流：避免连续请求把上游打限频；顺序模式下就是严格串行间隔。
      if (LIMITS.intervalMs > 0 && i + 1 < sel.length) {
        await Safeguards.sleep(LIMITS.intervalMs);
      }
    }
  };
  // 顺序下载（默认）：1 个 worker 按集号从小到大；并发模式才用 concurrency。
  const n = LIMITS.sequential ? 1 : Math.max(1, Math.min(LIMITS.concurrency, sel.length));
  const workers = [];
  for (let i = 0; i < n; i++) workers.push(worker());
  await Promise.all(workers);

  t.finishedAt = Date.now();
  // 一集都没成功才算任务失败；部分失败仍算完成（失败集号在快照里给前端展示）。
  // 用 done 判定而不是「失败数 === 本次集数」：重试时 failed 里还留着
  // 本次没重试的其它失败集，按后者判定会把有成功的任务误标成失败。
  t.status = t.cancelled ? 'cancelled' : (t.done === 0 ? 'failed' : 'done');
  saveTasks();
  const secs = ((t.finishedAt - t0) / 1000).toFixed(1);
  const failPart = t.failed.length > 0
    ? '，失败 ' + t.failed.length + ' 集（集号：' + t.failed.map((f) => f.index).join('、') + '）'
    : '';
  const stopPart = t.circuitStop
    ? '，因上游熔断等待超时提前停止（上游恢复后可重新提交该集范围，已下的集走缓存）'
    : '';
  Log.info((isRetry ? '下载任务 ' + t.id + ' 重试结束：' : '下载任务 ' + t.id + ' 结束：')
    + t.title + ' 成功 ' + t.done + '/' + t.total + ' 集' + failPart + stopPart + '，用时 ' + secs + 's');
}

/**
 * 重试任务里最终失败的剧集（用户在「下载进度」卡片里手动触发）。
 *
 * 与 start 的区别：
 *   - 不新建任务，直接在原任务对象上继续跑，前端看到的 id 不变、进度条延续；
 *   - 本次要下的不是集号范围，而是失败列表里的集号，需要重新取剧集拿 vid；
 *   - 同一集最多手动重试 MAX_RETRIES 次，防止无限重试。
 *
 * @param {string} id 任务 id
 * @param {number[]|null} indexes 指定重试的集号；null / 空数组 = 全部失败集
 * @returns {Promise<object>} 任务（已回到 running）
 * @throws {Error} 任务不存在 / 进行中 / 无失败集 / 集号不在失败列表 / 已达重试上限
 */
async function retry(id, indexes) {
  const t = get(id);
  if (t === null) throw new Error('任务不存在或已过期');
  if (t.status === 'running' || t.status === 'queued') throw new Error('该任务正在下载或排队中，请等待当前任务结束');
  if (t.failed.length === 0) throw new Error('该任务没有失败的剧集');

  const want = (indexes === null || indexes === undefined || indexes.length === 0)
    ? null : indexes.map((i) => Number(i));
  const picked = want === null ? t.failed.slice() : t.failed.filter((f) => want.indexOf(Number(f.index)) !== -1);
  if (picked.length === 0) throw new Error('指定的集号不在失败列表中');

  const allowed = picked.filter((f) => (t.retried.get(Number(f.index)) || 0) < MAX_RETRIES);
  if (allowed.length === 0) {
    throw new Error('失败剧集已达重试上限（每集最多 ' + MAX_RETRIES + ' 次）');
  }

  const detail = await Client.getEpisodes(t.seriesId);
  const epsAll = Json.optArr(detail === null || detail === undefined ? null : detail.episodes);
  const byIndex = new Map();
  for (const eObj of epsAll) {
    const e = Json.optObj(eObj);
    if (e !== null) byIndex.set(Number(e.index), e);
  }

  const sel = [];
  for (const f of allowed) {
    const idx = Number(f.index);
    const ep = byIndex.get(idx);
    if (ep === undefined) {
      // 上游已没有这一集：保留原失败记录，只提示，不静默吞掉
      Log.warn('重试下载 ' + t.title + ' 第 ' + idx + ' 集失败：上游已无该集，跳过');
      continue;
    }
    t.retried.set(idx, (t.retried.get(idx) || 0) + 1);
    sel.push(ep);
  }
  if (sel.length === 0) throw new Error('失败剧集在上游已不存在，无法重试');

  // 先把待重试的失败项摘掉：downloadOne 失败时会重新 push 一条，
  // 不摘的话同一集会在列表里出现两次（成功时也不会残留旧失败记录）。
  const retrySet = new Set(sel.map((e) => Number(e.index)));
  t.failed = t.failed.filter((f) => !retrySet.has(Number(f.index)));

  t.status = 'running';
  t.error = null;
  t.finishedAt = 0;
  Log.info('下载任务 ' + t.id + ' 重试 ' + sel.length + ' 集：' + t.title
    + ' 第 ' + sel.map((e) => Number(e.index)).join('、') + ' 集');

  // 与 start 一样进全局队列，立即返回快照。
  enqueue(t, sel, true);
  return t;
}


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
  saveTasks();
  Log.info('下载任务 ' + t.id + ' 已被用户取消：' + t.title);
  return t;
}

/** 从任务表移除一条记录。只删记录，不动磁盘上已下载的成品。 */
function remove(id) {
  const t = get(id);
  if (t === null) throw new Error('任务不存在或已过期');
  if (t.status === 'running' || t.status === 'queued') throw new Error('任务正在下载或排队中，请先取消');
  TASKS.delete(t.id);
  saveTasks();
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
  let m = /S\d+E(\d+)\.mp4$/i.exec(f);
  if (m === null) m = /S\d+E(\d+)\.nfo$/i.exec(f);
  if (m !== null) return Number(m[1]);
  m = /^第(\d+)集\.(?:mp4|nfo)$/i.exec(f);
  return m === null ? 0 : Number(m[1]);
}

/** 季目录名：<剧名> 第NN季；返回季号，不是季目录返回 0。 */
function seasonIndexOf(name) {
  const m = /^(.*) 第(\d{1,2})季$/.exec(String(name === null || name === undefined ? '' : name));
  return m === null ? 0 : Number(m[2]);
}

/**
 * 把前端传来的目录名解析成绝对路径。
 * 接受「剧名」或「剧名/剧名 第NN季」两级；任何越界写法一律拒绝。
 */
function resolveSubDir(name) {
  const raw = String(name === null || name === undefined ? '' : name).replace(/\\/g, '/').replace(/\/+$/, '');
  if (raw === '' || raw.indexOf('..') >= 0) throw new Error('目录名非法');
  const parts = raw.split('/');
  if (parts.length < 1 || parts.length > 2) throw new Error('目录名非法');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || /[\/:*?"<>|]/.test(p)) throw new Error('目录名非法');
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
      if (!/\.mp4$/i.test(f)) continue;
      const nfoPath = path.join(dir, f.replace(/\.mp4$/i, '.nfo'));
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
    if (!/\.(?:mp4|nfo)$/i.test(f)) continue;
    try {
      fs.unlinkSync(path.join(dir, f));
      removed++;
    } catch (e) { /* 删不掉就跳过 */ }
  }
  if (removed === 0) throw new Error('该集文件不存在');
  Log.info('已删除 ' + dirName + ' 第 ' + idx + ' 集');
  return { removed: '第' + idx + '集', whole: false };
}


module.exports = {
  start,
  retry,
  get,
  snapshot,
  settings,
  updateSettings,
  list,
  cancel,
  remove,
  scanFiles,
  deleteFiles,
  resume,
  saveTasks,
  loadTasks,
  MAX_RETRIES,
};
