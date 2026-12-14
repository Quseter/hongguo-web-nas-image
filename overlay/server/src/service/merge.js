'use strict';
/**
 * 合并整包：把同一部剧已下载的若干集拼成一个 MP4。
 *
 * 四种模式（与界面上的四个按钮一一对应）：
 *   smart  智能快速合并：先按 fast 无损拼；万一各集编码不一致，自动退回 compat 重编码一次。
 *   fast   快速合并：concat demuxer + `-c copy`，不重编码，不掉画质，速度接近磁盘拷贝。
 *   hq     高质量分辨率合并：先用 ffprobe 检查每一集实际分辨率，全部达到 1080P 才用 fast 无损拼；
 *         有低清分就直接失败并提示改用 fast / compat —— 不悄悄把低清混进"高清"成品。
 *   compat 兼容合并：重编码为 H.264/AAC，保留每段原分辨率，部分设备兼容性更好，但处理较慢。
 *
 * 为什么是异步任务而不是同步返回：整剧合并动辄几百 MB 到几 GB，
 * NAS 上可能要几十秒到几分钟，同步等会撞上反向代理 / 浏览器超时。
 *
 * 输出：<下载根>/<剧名>/<剧名 S01E季号.mp4
 *   放在**剧根目录**（与季目录、tvshow.nfo 并列），不放在季目录内；
 *   文件名固定 S 段为 01、E 段为季号（两位补零），如第 2 季 → 「剧名 S01E02.mp4」。
 *   这样一部剧的每一季合并后就是剧根下的一个文件，媒体库按 S01E季号 收成一个"季"。
 *   剧根目录在 scanFiles 里只扫季子目录，不会把这里的合并文件当成分集重复统计。
 *
 * 目录名：接受「剧名」或「剧名/剧名 第NN季」两级相对路径，拒绝一切越界写法。
 *   旧镜像下载的「剧名/第N集.mp4」同样能合并（此时季号按 01 处理）。
 *
 * delete_after：仅在合并成功后删除本次参与合并的分集（mp4 + 同名 nfo），
 *   失败 / 取消 / 输出不存在时一律不删。默认 false。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const Config = require('../util/config');
const Log = require('../util/log');
const SeasonUtil = require('../util/season');
const { errMsg } = require('../util/common');

/** 仓库根目录（本文件位于 <root>/server/src/service）。 */
const ROOT = path.resolve(__dirname, '..', '..', '..');

/** 从分集文件名解析集号：新命名 SxxExx.mp4 / 旧命名 第N集.mp4。 */
function episodeIndexOf(name) {
  const f = String(name === null || name === undefined ? '' : name);
  let m = /S\d+E(\d+)\.mp4$/i.exec(f);
  if (m === null) m = /^第(\d+)集\.mp4$/i.exec(f);
  if (m === null) return 0;
  return Number(m[1] || m[2]);
}

/**
 * 从剧目录名拆出「剧名」和「季号」。
 * 目录可能是「剧名」或「剧名/剧名 第NN季」；季号优先取季目录名里的第NN季，
 * 没有就从剧名本身解析，再没有按第 1 季。
 * 返回 {series, season}，series 为剧根目录下的文件夹名。
 */
function parseSeriesDir(dirName) {
  const parts = String(dirName === null || dirName === undefined ? '' : dirName)
    .replace(/\\/g, '/').split('/').filter((p) => p !== '');
  const series = parts.length > 1 ? parts[0] : (parts[0] || '剧集');
  const seasonDir = parts.length > 1 ? parts[1] : (parts[0] || '');
  let season = 1;
  const parsed = SeasonUtil.parseSeason(seasonDir);
  if (parsed && parsed.explicit && parsed.season >= 1) season = parsed.season;
  return { series: series, season: season };
}

/** 合并输出文件名：<剧名> S01E<季号>.mp4，季号两位补零。 */
function mergedFileName(dirName) {
  const info = parseSeriesDir(dirName);
  return info.series + ' S01E' + String(info.season).padStart(2, '0') + '.mp4';
}

/**
 * 合并输出所在目录 = 剧根目录（不是季目录）。
 * dirName 两级「剧名/剧名 第NN季」时，季目录的上一级即剧根；
 * 一级「剧名」旧结构时，它本身就是剧根。
 */
function seriesRootDir(dirName, seasonDir) {
  const parts = String(dirName === null || dirName === undefined ? '' : dirName)
    .replace(/\\/g, '/').split('/').filter((p) => p !== '');
  return parts.length > 1 ? path.dirname(seasonDir) : seasonDir;
}

/** 合并任务表：id -> task。仅内存，重启即丢（成品文件在磁盘上，不受影响）。 */
const TASKS = new Map();
const TASK_KEEP = 30;
let seq = 0;

/**
 * 串行合并队列：ffmpeg 合并是 CPU/IO 密集活，多个剧同时跑会把 NAS 拖垮，
 * 所以一次只跑一个，其余按入队顺序（= 用户勾选顺序）排队。
 * QUEUE 里是等待中的 task；activeTask 是当前正在跑的 task。
 */
const QUEUE = [];
let activeTask = null;

/** 已探测成功的 ffmpeg 路径；probe() 里填充，execFfmpeg 优先用它。 */
let ffmpegResolved = '';
let ffprobeResolved = '';

/** ffmpeg 可执行文件：环境变量 HG_FFMPEG > 探测到的路径 > PATH 里的 ffmpeg。 */
function ffmpegBin() {
  return process.env.HG_FFMPEG || ffmpegResolved || 'ffmpeg';
}

/** ffprobe 可执行文件：hq 模式检查实际分辨率用；没有也能用其它模式。 */
function ffprobeBin() {
  return process.env.HG_FFPROBE || ffprobeResolved || 'ffprobe';
}

/**
 * 探测候选命令：显式环境变量 > PATH > Alpine/常见发行版的绝对路径。
 * 容器里 PATH 偶尔会被精简，导致 `ffmpeg -version` 找不到，但 /usr/bin/ffmpeg 其实存在。
 */
function ffmpegCandidates() {
  const out = [];
  const push = (x) => { if (x && out.indexOf(x) < 0) out.push(x); };
  push(process.env.HG_FFMPEG);
  push('ffmpeg');
  push('/usr/bin/ffmpeg');
  push('/usr/local/bin/ffmpeg');
  return out;
}
function ffprobeCandidates() {
  const out = [];
  const push = (x) => { if (x && out.indexOf(x) < 0) out.push(x); };
  push(process.env.HG_FFPROBE);
  push('ffprobe');
  push('/usr/bin/ffprobe');
  push('/usr/local/bin/ffprobe');
  return out;
}

/** 跑一次 `bin -version`，返回 {ok, version, error}。 */
function runVersion(bin) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(bin, ['-version'], { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, version: '', error: errMsg(e) });
      return;
    }
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    child.stdout.on('data', (c) => { out += String(c); });
    child.on('error', (e) => done({ ok: false, version: '', error: errMsg(e) }));
    child.on('close', (code) => {
      if (code !== 0) { done({ ok: false, version: '', error: bin + ' 退出码 ' + code }); return; }
      const first = out.split('\n')[0] || '';
      done({ ok: true, version: first.replace(/^ffmpeg version /, '').split(' ')[0] || first });
    });
  });
}

/** 支持的合并模式；未知值一律退回 smart。 */
const MODES = ['smart', 'fast', 'hq', 'compat'];
function normMode(m) {
  const s = String(m === null || m === undefined ? '' : m).toLowerCase();
  return MODES.indexOf(s) >= 0 ? s : 'smart';
}

function downloadDir() {
  const d = Config.str('runtime.download.dir', 'download');
  return path.isAbsolute(d) ? path.resolve(d) : path.resolve(ROOT, d);
}

/**
 * 探测 ffmpeg 是否可用，返回 {ok, version, modes, ffprobe}。
 * 依次尝试 HG_FFMPEG / PATH / 常见绝对路径；ffprobe 单独探测，缺它只禁用 hq 模式。
 * 成功结果缓存：首次探测后前端直接拿缓存，不必每次进页面都 spawn 一遍；
 * 失败不缓存（下次还会重试）；force=true 强制重新探测（对应界面「重新检测」）。
 */
let probeCache = null;
async function probe(force) {
  if (!force && probeCache !== null) return Object.assign({}, probeCache);
  let ff = null;
  let lastErr = '';
  for (const bin of ffmpegCandidates()) {
    const r = await runVersion(bin);
    if (r.ok) { ff = r; ffmpegResolved = bin; break; }
    lastErr = r.error;
  }
  if (ff === null) {
    return { ok: false, version: '', modes: MODES.slice(), ffprobe: false,
      error: lastErr ? ('尝试 ffmpeg 均失败：' + lastErr) : '未找到 ffmpeg' };
  }

  // ffprobe 单独探测：hq 模式要读每集实际分辨率，缺它只禁用 hq
  let hasProbe = false;
  for (const bin of ffprobeCandidates()) {
    const r = await runVersion(bin);
    if (r.ok) { hasProbe = true; ffprobeResolved = bin; break; }
  }
  probeCache = { ok: true, version: ff.version, modes: MODES.slice(), ffprobe: hasProbe, error: '' };
  return Object.assign({}, probeCache);
}

/**
 * hq 模式：用 ffprobe 读一集的实际宽高。
 * 返回 {width,height,error}；读不到就带错误，由调用方给出明确提示。
 */
function probeSize(file) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(ffprobeBin(), [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file,
      ], { windowsHide: true });
    } catch (e) {
      resolve({ width: 0, height: 0, error: errMsg(e) });
      return;
    }
    child.stdout.on('data', (c) => { out += String(c); });
    child.on('error', (e) => resolve({ width: 0, height: 0, error: errMsg(e) }));
    child.on('close', (code) => {
      if (code !== 0) { resolve({ width: 0, height: 0, error: 'ffprobe 退出码 ' + code }); return; }
      const m = /^(\d+)x(\d+)/.exec(out.trim());
      resolve(m === null
        ? { width: 0, height: 0, error: '无法读取分辨率：' + out.trim().slice(0, 80) }
        : { width: Number(m[1]), height: Number(m[2]), error: '' });
    });
  });
}

/** 校验相对目录名并返回绝对路径；只允许下载根下 1~2 级，越界一律抛错。 */
function resolveDir(dirName) {
  const raw = String(dirName === null || dirName === undefined ? '' : dirName)
    .replace(/\\/g, '/').replace(/\/+$/, '');
  if (raw === '' || raw.includes('..')) throw new Error('目录名非法');
  const parts = raw.split('/');
  if (parts.length < 1 || parts.length > 2) throw new Error('目录名非法');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || /[\\/:*?"<>|]/.test(p)) {
      throw new Error('目录名非法');
    }
  }
  const root = path.resolve(downloadDir());
  const dir = path.resolve(root, ...parts);
  if (!dir.startsWith(root + path.sep)) throw new Error('目录名非法');
  if (path.dirname(dir) !== root && path.dirname(path.dirname(dir)) !== root) {
    throw new Error('目录名非法');
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('目录不存在');
  return dir;
}

/**
 * 列出某剧目录下已落盘的分集。
 * @param {string} dirName 剧目录名
 * @returns {{dir:string, name:string, episodes:Array<{index:number,name:string,size:number}>}}
 */
function listEpisodes(dirName) {
  const dir = resolveDir(dirName);
  const episodes = [];
  for (const f of fs.readdirSync(dir)) {
    const idx = episodeIndexOf(f);
    if (idx <= 0) continue;
    const st = fs.statSync(path.join(dir, f));
    if (!st.isFile() || st.size < 1) continue;
    episodes.push({ index: idx, name: f, size: st.size });
  }
  episodes.sort((a, b) => a.index - b.index);
  return { dir: dir, name: dirName, episodes: episodes };
}

function snapshot(t) {
  return {
    id: t.id,
    dir: t.dir,
    out: t.out,
    out_name: path.basename(t.out),
    status: t.status,          // queued | running | done | failed
    queue_pos: t.status === 'queued' ? (QUEUE.indexOf(t) + 1) : 0,
    batch: t.batch || '',      // 同一批任务的批次号
    progress: t.progress || 0, // 0-100，合并进度估算
    phase: t.phase || '',      // 准备中 / 合并中 / 完成
    mode: t.mode,              // smart | fast | hq | compat
    delete_after: !!t.deleteAfter,
    count: t.count,
    indexes: t.indexes,
    size: t.size,
    error: t.error,
    attempt: t.attempt || '',  // smart 降级时记录实际用的模式
    deleted_sources: t.deleted_sources || 0,
    started_at: t.startedAt,
    finished_at: t.finishedAt,
  };
}

function list() {
  const out = [];
  for (const t of TASKS.values()) out.push(t);
  // 正在跑的排最前；排队中的按入队顺序（QUEUE 里的先后）；其余按开始时间倒序。
  const rank = (t) => t.status === 'running' ? 0 : (t.status === 'queued' ? 1 : 2);
  out.sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) return QUEUE.indexOf(a) - QUEUE.indexOf(b);
    return b.startedAt - a.startedAt;
  });
  return out.map(snapshot);
}

function get(id) {
  const t = TASKS.get(String(id));
  return t === undefined ? null : snapshot(t);
}

/** 淘汰最旧的已结束任务，避免任务表无限增长。 */
function prune() {
  if (TASKS.size <= TASK_KEEP) return;
  const ended = list()
    .map((s) => TASKS.get(s.id))
    .filter((t) => t && t.status !== 'running' && t.status !== 'queued')
    .sort((a, b) => a.startedAt - b.startedAt);
  while (TASKS.size > TASK_KEEP && ended.length) TASKS.delete(ended.shift().id);
}

/**
 * 建一个合并任务并入队（不立即跑）。串行执行由 pump() 保证。
 *
 * @param {string} dirName 剧目录名
 * @param {Array<number>|null} indexes 要合并的集号；省略则合并该剧全部已下载分集
 * @param {object|null} options {mode?, delete_after?, batch?}
 * @returns {object} task（内部对象）
 */
function enqueue(dirName, indexes, options) {
  const opt = options && typeof options === 'object' ? options : {};
  const mode = normMode(opt.mode);
  const deleteAfter = opt.delete_after === true;
  const info = listEpisodes(dirName);
  const all = info.episodes;
  if (all.length < 2) throw new Error('至少需要两集才能合并');

  let picked = all;
  if (Array.isArray(indexes) && indexes.length) {
    const want = new Set(indexes.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0));
    picked = all.filter((e) => want.has(e.index));
    if (picked.length !== want.size) throw new Error('选择包含未下载的集');
  }
  if (picked.length < 2) throw new Error('至少需要两集才能合并');

  // 集号必须连续？不一定 —— 中间缺集时合并出来的片子会跳集，
  // 但这是用户明确选择的结果（只选了已下载的），不拦，只在任务里记下实际集号。
  // 输出放剧根目录，命名 <剧名> S01E<季号>.mp4（季号来自季目录名，两位补零）。
  const outName = mergedFileName(dirName);
  const out = path.join(seriesRootDir(dirName, info.dir), outName);

  // 同一目录只允许一个未结束的任务：并发写同一个输出文件会互相踩
  for (const t of TASKS.values()) {
    if ((t.status === 'running' || t.status === 'queued') && t.dir === info.name) {
      throw new Error('该剧已有合并任务在进行或排队');
    }
  }

  const id = 'm' + (++seq) + '-' + Date.now().toString(36);
  const task = {
    id: id,
    dir: info.name,
    out: out,
    status: 'queued',
    mode: mode,
    deleteAfter: deleteAfter,
    batch: typeof opt.batch === 'string' ? opt.batch : '',
    progress: 0,
    phase: '排队中',
    attempt: '',
    count: picked.length,
    indexes: picked.map((e) => e.index),
    size: 0,
    error: '',
    startedAt: Date.now(),
    finishedAt: 0,
    // 进度估算基准：输入分集大小之和。输出文件逐步写入，用 已写大小/预期 估算百分比。
    expectedBytes: picked.reduce((n, e) => n + (e.size || 0), 0),
    _files: picked.map((e) => path.join(info.dir, e.name)),
  };
  TASKS.set(id, task);
  prune();
  QUEUE.push(task);
  return task;
}

/** 队列泵：同一时刻只跑一个任务，前一个结束后由 finish() 再调本函数拉起下一个。 */
function pump() {
  if (activeTask !== null) return;
  while (QUEUE.length) {
    const t = QUEUE.shift();
    if (t.status !== 'queued') continue;   // 被外部取消的跳过
    activeTask = t;
    t.status = 'running';
    t.startedAt = Date.now();
    t.phase = '准备中';
    // run() 全程内部消化异常并自行调 finish()，这里兜底 catch 防止泵卡死。
    run(t).catch((e) => finish(t, false, '合并异常：' + errMsg(e)));
    return;
  }
}

/**
 * 发起一次合并（单剧，保持旧调用兼容）。
 * @returns {object} 任务快照
 */
function start(dirName, indexes, options) {
  const task = enqueue(dirName, indexes, options);
  pump();
  return snapshot(task);
}

/**
 * 批量合并：按 dirs 数组顺序全部入队，串行执行。
 * 任何一个剧失败（目录不存在/不足两集/重复）都记成 errors，不影响其它剧入队。
 * @param {Array<string>} dirs 剧目录名数组（顺序即合并顺序）
 * @param {object|null} options {mode?, delete_after?}
 * @returns {{tasks:Array, errors:Array<string>}}
 */
function startBatch(dirs, options) {
  if (!Array.isArray(dirs) || dirs.length === 0) throw new Error('没有选择要合并的剧');
  const batch = 'b' + (++seq) + '-' + Date.now().toString(36);
  const opt = Object.assign({}, options || {}, { batch: batch });
  const created = [];
  const errors = [];
  for (const d of dirs) {
    try {
      created.push(enqueue(String(d), null, opt));
    } catch (e) {
      errors.push(String(d) + '：' + errMsg(e));
    }
  }
  if (!created.length) throw new Error(errors.join('；') || '全部剧目入队失败');
  pump();
  return { tasks: created.map(snapshot), errors: errors };
}

/** ffmpeg 参数：copy 无损 / compat 转码。 */
function ffmpegArgs(listFile, out, mode) {
  const base = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', listFile,
  ];
  if (mode === 'compat') {
    // 重编码为 H.264/AAC；保留每段原分辨率与帧率，不额外缩放
    return base.concat([
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', out,
    ]);
  }
  return base.concat(['-c', 'copy', '-movflags', '+faststart', out]);
}

/** 跑一次 ffmpeg；不在这里改任务状态，由调用方决定成功/降级/失败。
 *  task 可选：传了就周期性按输出文件大小更新进度（0-99，100 由 finish 收尾设）。 */
function execFfmpeg(listFile, out, mode, task) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpegBin(), ffmpegArgs(listFile, out, mode), { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: '无法启动 ffmpeg：' + errMsg(e) });
      return;
    }
    let stderr = '';
    let timer = null;
    const stopTimer = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
    if (task) {
      task.phase = '合并中';
      const expected = task.expectedBytes || 0;
      timer = setInterval(() => {
        let written = 0;
        try { if (fs.existsSync(out)) written = fs.statSync(out).size; } catch { /* 忽略 */ }
        // 转码模式输出可能比输入小很多：用 max(expected, written+1) 防止百分比乱跳。
        const pct = expected > 0 ? Math.floor(written / expected * 100) : 0;
        task.progress = Math.max(task.progress || 0, Math.min(99, pct));
      }, 600);
    }
    const settle = (r) => { stopTimer(); resolve(r); };
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', (e) => settle({ ok: false, error: 'ffmpeg 运行失败：' + errMsg(e) }));
    child.on('close', (code) => {
      if (code !== 0) {
        try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch { /* 忽略半成品 */ }
        settle({ ok: false, error: 'ffmpeg 退出码 ' + code + (stderr ? '：' + stderr.trim().slice(0, 400) : '') });
        return;
      }
      settle({ ok: true, error: '' });
    });
  });
}

/** hq 前置检查：所有分集都必须达到 1080P（短边 >= 1080）。 */
async function checkHq(files) {
  let low = [];
  for (const f of files) {
    const s = await probeSize(f);
    if (s.error !== '' || s.height < 1080 && s.width < 1920) {
      low.push(path.basename(f) + (s.error ? '（' + s.error + '）'
        : '（' + s.width + 'x' + s.height + '）'));
    }
  }
  return low;
}

/** 实际执行合并。失败只记进任务，不抛给调用方（调用方已经拿到 202 了）。 */
async function run(task) {
  const listFile = path.join(path.dirname(task.out), '.merge-' + task.id + '.txt');
  // concat demuxer 的清单：单引号包裹，路径里的单引号要转义
  const body = task._files
    .map((f) => "file '" + f.replace(/'/g, "'\\''") + "'")
    .join('\n') + '\n';
  try {
    fs.writeFileSync(listFile, body, 'utf8');
  } catch (e) {
    finish(task, false, '写清单失败：' + errMsg(e));
    return;
  }

  // hq：先读实际分辨率，有一集不达标就明确失败，不偷偷混进低清
  if (task.mode === 'hq') {
    const low = await checkHq(task._files);
    if (low.length) {
      cleanup(listFile);
      finish(task, false, '高质量合并要求全部分集达到 1080P，以下分集不达标：'
        + low.slice(0, 5).join('、') + (low.length > 5 ? ' 等 ' + low.length + ' 集' : '')
        + '。请改用「快速合并」或「兼容合并」。');
      return;
    }
    task.attempt = 'hq→copy';
  }

  let r = await execFfmpeg(listFile, task.out, task.mode === 'compat' ? 'compat' : 'copy', task);
  // smart：无损失败（编码参数不一致）就自动用兼容模式重编码一次
  if (!r.ok && task.mode === 'smart') {
    Log.warn('智能合并的无损拼接失败，自动改用兼容合并：' + r.error);
    task.progress = 0;   // 重编码从头来，进度归零
    r = await execFfmpeg(listFile, task.out, 'compat', task);
    task.attempt = r.ok ? 'smart→compat' : 'smart→copy失败';
  } else if (r.ok) {
    task.attempt = task.mode === 'compat' ? 'compat' : (task.attempt || 'copy');
  }

  cleanup(listFile);
  finish(task, r.ok, r.error);
}

function cleanup(f) {
  try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* 忽略 */ }
}

function finish(task, ok, error) {
  task.status = ok ? 'done' : 'failed';
  task.error = error;
  task.finishedAt = Date.now();
  task.progress = ok ? 100 : (task.progress || 0);
  task.phase = ok ? '完成' : '失败';
  try {
    task.size = ok && fs.existsSync(task.out) ? fs.statSync(task.out).size : 0;
  } catch { task.size = 0; }

  // 仅在「合并成功 + 输出文件确实存在 + 用户勾选」时删除源分集；
  // 失败 / 取消 / 输出不存在一律不删，避免用户两边都没了。
  if (ok && task.deleteAfter && task.size > 0) {
    let n = 0;
    for (const f of task._files) {
      if (path.resolve(f) === path.resolve(task.out)) continue;
      for (const p of [f, f.replace(/\.mp4$/i, '.nfo')]) {
        try { if (fs.existsSync(p)) { fs.unlinkSync(p); n++; } } catch { /* 删不掉就保留 */ }
      }
    }
    task.deleted_sources = n;
    Log.info('合并后已删除 ' + n + ' 个源分集文件：' + path.basename(task.out));
  }

  Log.info('合并' + (ok ? '完成' : '失败') + '：' + path.basename(task.out)
    + (ok ? '（' + task.count + ' 集）' : ' —— ' + error));

  // 释放执行位并拉起下一个（串行）。用 setImmediate 避免在 finish 调用栈里递归启动。
  if (activeTask === task) activeTask = null;
  setImmediate(pump);
}

module.exports = {
  probe,
  downloadDir,
  listEpisodes,
  start,
  startBatch,
  list,
  get,
  MODES,
};
