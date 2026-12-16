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
 * 输出：<合并根>/<剧名>/<剧名 S01E季号.mp4
 *   合成片与下载成品彻底分开：分集留在下载根（默认 /downloads），
 *   合并成片写到**独立的合并根**（默认 /local，环境变量 HONGGUO_LOCAL_DIR 可改）。
 *   文件名保持原样：固定 S 段 01、E 段季号（两位补零），第 2 季 → 「剧名 S01E02.mp4」。
 *   每个剧目录只放一个 tvshow.nfo（字段沿用下载版，title 追加"（整季合并）"）+ 封面，
 *   不放 season.nfo / 单集 nfo。合并目录不属于下载根，scanFiles 不会扫到，互不干扰。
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
const Nfo = require('./nfo');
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
 * 合并成片输出根目录：环境变量 HONGGUO_LOCAL_DIR > 配置 runtime.merge.dir > '/local'。
 * 与下载目录分开 —— 分集留在下载根，合并片单独落这里，方便媒体库只收录成片。
 */
function mergeDir() {
  // 环境变量优先且直接读 process.env —— 极空间热挂载只替换 merge.js，
  // 镜像里的 config.js 未必有 runtime.merge.dir 的 ENV_OF 映射，不能只靠 Config。
  let d = '';
  if (process.env.HONGGUO_LOCAL_DIR) d = String(process.env.HONGGUO_LOCAL_DIR).trim();
  if (d === '') d = Config.str('runtime.merge.dir', '');
  d = String(d === null || d === undefined ? '' : d).trim();
  if (d === '') d = '/local';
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

/**
 * ffprobe 读一集的完整编码信息，用于合并前的「是否需要归一化」判定。
 * 签名只取解码配置字段（不取码率/时长这类统计值）——这正是桌面版
 * buildMergePlan 的做法：concat -c copy 要求各集的编码配置一致，
 * 码率不同无所谓，但 codec/profile/level/宽高/pix_fmt/SAR/帧率/时间基
 * 任一不同，直接 copy 拼出来的片子就会花屏或 muxer 报 Invalid data。
 * 返回 {ok, codec, audioCodec, w, h, fps, time_base, vSig, aSig, audio, duration, size, error}
 */
function probeStream(file) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn(ffprobeBin(), [
        '-v', 'error',
        '-show_entries',
        'stream=index,codec_type,codec_name,profile,level,width,height,pix_fmt,sample_aspect_ratio,r_frame_rate,time_base,duration,sample_rate,channels,channel_layout:format=duration',
        '-of', 'json', file,
      ], { windowsHide: true });
    } catch (e) { resolve({ ok: false, error: errMsg(e) }); return; }
    child.stdout.on('data', (c) => { out += String(c); });
    child.stderr.on('data', (c) => { err += String(c); });
    child.on('error', (e) => resolve({ ok: false, error: errMsg(e) }));
    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ ok: false, error: 'ffprobe 退出码 ' + code + (err ? '：' + err.trim().slice(0, 200) : '') });
        return;
      }
      let j;
      try { j = JSON.parse(out); } catch (e) { resolve({ ok: false, error: 'ffprobe 输出解析失败' }); return; }
      const streams = Array.isArray(j.streams) ? j.streams : [];
      const v = streams.find((s) => s.codec_type === 'video');
      const a = streams.find((s) => s.codec_type === 'audio');
      if (!v) { resolve({ ok: false, error: '未找到视频流（可能损坏或为非标准编码）' }); return; }
      const w = Number(v.width) || 0, h = Number(v.height) || 0;
      const dur = Number((j.format && j.format.duration) || v.duration) || 0;
      if (w <= 0 || h <= 0 || dur <= 0) {
        resolve({ ok: false, error: '无有效画面尺寸或时长（' + w + 'x' + h + '，' + dur + 's）' });
        return;
      }
      // 完整解码配置签名：仅用于记录/提示，不再直接触发整季重编码
      const vSig = [v.codec_name, v.profile, v.level, w, h, v.pix_fmt,
        v.sample_aspect_ratio || '', v.r_frame_rate, v.time_base].join('|');
      // 硬签名：真正决定 concat -c copy 能否无损拼接的字段只有 codec/宽高/像素格式/SAR。
      // profile、level、帧率、时间基的差异交给 concat 自己处理（必要时 smart 会降级 compat），
      // 不再因为这点软差异就把整季重编码 —— 重编码是画质损失的头号来源。
      const vHardSig = [v.codec_name, w, h, v.pix_fmt, v.sample_aspect_ratio || ''].join('|');
      const aSig = a ? [a.codec_name, a.sample_rate, a.channels, a.channel_layout || '', a.time_base].join('|') : '';
      resolve({
        ok: true,
        codec: String(v.codec_name || ''),
        audioCodec: a ? String(a.codec_name || '') : '',
        w: w, h: h, fps: String(v.r_frame_rate || '30/1'),
        time_base: String(v.time_base || ''),
        vSig: vSig, vHardSig: vHardSig, aSig: aSig,
        audio: !!a, duration: dur,
      });
    });
  });
}

/**
 * 合并计划：判断要不要先把各集归一化。
 *   videoMode : copy（codec/宽高/pix_fmt/SAR 一致）| encode（硬配置不同，必须重编码）
 *   audioMode : none | copy（有音轨就原样 copy，不解码、不掉音质）
 *   needNormalize : 仅视频硬配置不同才为 true
 *
 * 2026-12-15 修正：原实现用「完整签名」判定，profile/level/帧率/时间基这类
 * 软差异也会触发整季重编码 —— 明明编码相同却全部重压，画质白白损失且极慢。
 * 现在软差异只记录成 notes，直接 copy 拼接；真出问题 smart 会自动降级 compat。
 * 音频一律 copy：我们踩过 -c:a aac 重编码坏 AAC 导致整体失败的坑，
 * 且不同采样率的 AAC 直接拼即使有轻微跳变，也远好过整片没声音。
 */
function buildMergePlan(infos) {
  if (!infos.length || infos.some((i) => !i || !i.ok)) {
    return { ok: false, needNormalize: false, error: '部分分集无法读取编码信息' };
  }
  const first = infos[0];
  const sameCodec = ['h264', 'hevc'].indexOf(first.codec) >= 0
    && infos.every((i) => i.codec === first.codec);
  // 只有硬签名不同才必须重编码；软差异交给 concat / smart 降级链处理
  const sameVideoSig = infos.every((i) => i.vHardSig === first.vHardSig);
  const softDiff = sameVideoSig && !infos.every((i) => i.vSig === first.vSig);
  const videoMode = (sameCodec && sameVideoSig) ? 'copy' : 'encode';

  const anyAudio = infos.some((i) => i.audio);
  const allAudio = infos.every((i) => i.audio);
  const sameAudioSig = anyAudio && allAudio && infos.every((i) => i.aSig === first.aSig);
  const audioMode = anyAudio ? 'copy' : 'none';
  const sameTimeBase = infos.every((i) => i.time_base === first.time_base);
  const needNormalize = videoMode === 'encode';

  let fps = 30;
  const parts = String(first.fps || '30/1').split('/').map(Number);
  if (Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] > 0) {
    fps = Math.min(60, Math.max(1, parts[0] / parts[1]));
  }
  const totalDur = infos.reduce((s, i) => s + (i.duration || 0), 0) || 1;
  const totalBytes = infos.reduce((s, i) => s + (i.size || 0), 0);
  let bitrate = Math.round(totalBytes * 8 / totalDur * 1.1 / 1000) * 1000;
  if (!Number.isFinite(bitrate) || bitrate <= 0) bitrate = 2000000;
  bitrate = Math.min(20000000, Math.max(300000, bitrate));

  const reasons = [];
  if (!sameCodec) reasons.push('编码不同');
  else if (!sameVideoSig) reasons.push('分辨率/像素格式/宽高比不同');
  // 以下仅作提示，不触发重编码（copy 失败时 smart 会自动降级 compat）
  const notes = [];
  if (softDiff) notes.push('帧率/时间基等参数略有差异（不影响无损拼接）');
  if (anyAudio && !sameAudioSig) notes.push('音频参数不同（按原样 copy）');
  if (!sameTimeBase) notes.push('时间基不同');

  return {
    ok: true, needNormalize: needNormalize, videoMode: videoMode, audioMode: audioMode,
    fps: fps, bitrate: bitrate, hasAudio: anyAudio, sameTimeBase: sameTimeBase,
    totalDur: totalDur, reasons: reasons, notes: notes,
  };
}

/**
 * 单集归一化的 ffmpeg 参数：统一 H.264/时间基 90000，保留各集原分辨率与原音轨。
 * 2026-12-15 修复两个硬伤：
 *   1) 原实现只写 '-map 0:v:0'，音频流根本没进输出，后面 -c:a 写得再对也没用，
 *      归一化后的每集都没有音轨 → 成片全程无声。现在显式 map 音频（'?' 表示可选）。
 *   2) 原实现用 -b:v <全季平均码率> + veryfast，属于「码率够但画质差」的组合，
 *      高分辨率集分到的码率尤其不够 → 画面发糊。改用 CRF 恒定质量 + fast preset。
 */
function ffmpegNormArgs(src, out, plan, audioMode) {
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-fflags', '+genpts+igndts+discardcorrupt', '-err_detect', 'ignore_err',
    '-i', src, '-map', '0:v:0',
  ];
  // ★ 必须显式映射音频流，否则成片无声。'?' = 该集无音轨时不报错。
  if (plan.hasAudio && audioMode !== 'none') args.push('-map', '0:a:0?');
  args.push(
    '-vf', 'setsar=1,fps=' + (Math.round(plan.fps * 100) / 100)
      + ',settb=1/90000,setpts=PTS-STARTPTS',
    // CRF 18 = 视觉近无损；preset fast 比 veryfast 同码率更清晰
    '-c:v', 'libx264', '-preset', 'fast', '-threads', '2',
    '-crf', '18', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-bf', '0', '-g', String(Math.round(plan.fps * 2)),
    '-video_track_timescale', '90000',
  );
  if (audioMode === 'encode' && plan.hasAudio) {
    args.push('-af', 'aresample=48000:async=1:first_pts=0,apad',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2');
  } else if (audioMode === 'copy' && plan.hasAudio) {
    // 首选：原样 copy，不解码坏 AAC，音质无损
    args.push('-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-f', 'mp4', out);
  return args;
}

/**
 * 执行单集归一化命令。按「输出文件增长」更新进度（base + span 区间），
 * 并挂与合并相同的停滞看门狗：只要文件还在变大就一直等，连续 STALL_MS
 * 不增长才判卡死 —— NAS 软编码 2~3GB 可能几十分钟，固定超时会误杀。
 */
function execNorm(args, out, task, expectedBytes, base, span) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { resolve({ ok: false, error: '无法启动 ffmpeg：' + errMsg(e) }); return; }
    let stderr = '', lastSize = -1, lastGrowAt = Date.now();
    let timedOut = false, settled = false;
    const timer = setInterval(() => {
      let written = 0;
      try { if (fs.existsSync(out)) written = fs.statSync(out).size; } catch { /* 忽略 */ }
      if (written > lastSize + 1024) { lastSize = written; lastGrowAt = Date.now(); }
      else if (lastSize < 0) { lastSize = written; lastGrowAt = Date.now(); }
      const pct = expectedBytes > 0 ? written / expectedBytes * 100 : 0;
      task.progress = Math.max(task.progress || 0,
        Math.min(base + span, Math.round(base + span * pct / 100)));
      if (!timedOut && Date.now() - lastGrowAt >= mergeStallMs()) {
        killNow('输出连续 ' + Math.round(mergeStallMs() / 60000) + ' 分钟未增长');
      }
    }, 600);
    const hardTimer = setTimeout(() => {
      killNow('超过绝对上限 ' + Math.round(mergeHardMs() / 3600000) + ' 小时');
    }, mergeHardMs());
    function killNow(why) {
      if (timedOut) return;
      timedOut = true;
      Log.warn('归一化停滞（' + why + '），终止 ffmpeg：' + path.basename(out));
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 忽略 */ } }, 3000);
      if (typeof hard.unref === 'function') hard.unref();
    }
    const settle = (r) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(hardTimer);
      resolve(r);
    };
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', (e) => settle({ ok: false, error: 'ffmpeg 运行失败：' + errMsg(e) }));
    child.on('close', (code) => {
      if (timedOut) {
        try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch { /* 忽略 */ }
        settle({ ok: false, error: '归一化超时：输出长时间未增长（源文件未删除）' });
        return;
      }
      if (code !== 0) {
        try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch { /* 忽略 */ }
        settle({ ok: false, error: 'ffmpeg 退出码 ' + code + (stderr ? '：' + stderr.trim().slice(0, 400) : '') });
        return;
      }
      settle({ ok: true, error: '' });
    });
  });
}

/** 把全部集逐集归一化到临时目录，返回 {ok, dir, files, error}。 */
async function normalizeAll(task, infos, plan) {
  const dir = path.join(path.dirname(task.out), '.hg-norm-' + task.id);
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { return { ok: false, dir: dir, files: [], error: '无法创建临时目录：' + errMsg(e) }; }
  const files = [];
  const span = 90 / infos.length;   // 归一化占 0-90%，concat 收尾占 90-99%
  for (let i = 0; i < infos.length; i++) {
    const out = path.join(dir, 'n' + i + '.mp4');
    const base = Math.round(i * span);
    let r = await execNorm(
      ffmpegNormArgs(task._files[i], out, plan, plan.audioMode), out, task,
      infos[i].size || 0, base, Math.round(span));
    // 音频 copy 失败 → 先试重编码保住声音；再失败才降到「仅视频」兜底出片。
    // 顺序很重要：原实现直接跳到 -an，这正是用户反馈「合成没声音」的另一条路径。
    if (!r.ok && plan.audioMode === 'copy' && plan.hasAudio) {
      Log.warn('第 ' + task.indexes[i] + ' 集音频 copy 失败，改用重编码重试：' + r.error);
      r = await execNorm(
        ffmpegNormArgs(task._files[i], out, plan, 'encode'), out, task,
        infos[i].size || 0, base, Math.round(span));
    }
    if (!r.ok && plan.hasAudio) {
      Log.warn('第 ' + task.indexes[i] + ' 集音频处理失败，改用仅视频重试：' + r.error);
      r = await execNorm(
        ffmpegNormArgs(task._files[i], out, plan, 'none'), out, task,
        infos[i].size || 0, base, Math.round(span));
      if (r.ok) task.norm_no_audio = true;
    }
    if (!r.ok) {
      return { ok: false, dir: dir, files: files,
        error: '第 ' + task.indexes[i] + ' 集统一编码失败：' + r.error };
    }
    files.push(out);
  }
  task.progress = 90;
  return { ok: true, dir: dir, files: files, error: '' };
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
    attempt: t.attempt || '',  // smart 降级/归一化时记录实际用的模式
    plan: t.plan || null,      // 编码探测结果：各集是否一致、为何要归一化
    no_audio: !!t.no_audio,    // 走到 videoonly 兜底：成品无声音，前端要提示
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
  // 成片写到独立的合并根 <mergeDir>/<剧名>/，文件名保持 <剧名> S01E<季号>.mp4。
  // 源剧根单独记在 srcSeries 上，合并成功后从那里取 tvshow.nfo + poster 复制过去。
  const outName = mergedFileName(dirName);
  const series = parseSeriesDir(dirName).series;
  const out = path.join(mergeDir(), series, outName);
  const srcSeries = seriesRootDir(dirName, info.dir);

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
    srcSeries: srcSeries,   // 下载根下的剧根，tvshow.nfo / poster 的数据源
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

/**
 * ffmpeg 参数：copy 无损 / compat 转码 / videoonly 保视频兜底。
 *
 * 红果分集里偶发损坏的 AAC 帧（QMF subbands 异常、SBR reset 失败、
 * "Invalid data found when processing input"，ffmpeg 退出码 234 = -EINVAL）。
 * 三层对策：
 *   1) 输入侧统一 -fflags +discardcorrupt + -err_detect ignore_err，
 *      让 ffmpeg 丢弃坏包而不是解码后整体失败；
 *   2) compat 只重编码视频（解决各集视频参数不一致），音频改 copy —— 不解码
 *      就不会触发坏 AAC 的解码错误，且音质无损；
 *   3) 万一音频流参数差异仍太大，videoonly 兜底：只保视频（-an），
 *      至少出片，并在任务里明确标注成品无声音。
 * 注意：输入选项（-fflags / -err_detect）必须放在 -i 之前才生效。
 */
function ffmpegArgs(listFile, out, mode) {
  const base = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-fflags', '+genpts+igndts+discardcorrupt',
    '-err_detect', 'ignore_err',
    '-f', 'concat', '-safe', '0', '-i', listFile,
  ];
  if (mode === 'compat') {
    // 视频重编码统一参数，音频直接 copy 绕开坏 AAC 解码（音质无损）
    // 画质参数与归一化路径对齐，避免这条降级路径也把画面压糊
    return base.concat([
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-movflags', '+faststart', out,
    ]);
  }
  if (mode === 'videoonly') {
    // 最后兜底：音频彻底放弃，保住视频（画质仍按 CRF 18，别糊上加糊）
    return base.concat([
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-an',
      '-movflags', '+faststart', out,
    ]);
  }
  return base.concat(['-c', 'copy', '-movflags', '+faststart', out]);
}

/**
 * 停滞看门狗阈值。不再用"固定总时长"超时 —— 极空间 NAS 软编码 2~3GB 视频
 * 常要 40 分钟以上，固定 10~30 分钟会把正常的慢速重编码误杀（2026-12-14 的
 * 183 错误之后：compat 16 分钟、videoonly 10 分钟先后被掐断就是这个原因）。
 * 新判据：输出文件是否还在增长。只要还在变大就一直等；连续 STALL 毫秒
 * 大小完全不变才算真卡死。另有 HARD 绝对上限兜底，防止"龟速写但永远写不完"。
 * 可用环境变量 HG_MERGE_STALL_MS / HG_MERGE_HARD_MS 调整。
 */
function mergeStallMs() {
  const n = Number(process.env.HG_MERGE_STALL_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(n, 60000) : 10 * 60 * 1000;
}
function mergeHardMs() {
  const n = Number(process.env.HG_MERGE_HARD_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(n, 60 * 60 * 1000) : 6 * 60 * 60 * 1000;
}

/** 跑一次 ffmpeg；不在这里改任务状态，由调用方决定成功/降级/失败。
 *  task 可选：传了就周期性按输出文件大小更新进度（0-99，100 由 finish 收尾设），
 *  并挂"停滞看门狗"：输出文件连续 STALL_MS 不增长（真卡死）才终止 ffmpeg，
 *  慢速但持续写入的重编码不会被误杀；另有 HARD_MS 绝对上限兜底。 */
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
    let watchdog = null;
    let timedOut = false;
    let settled = false;
    let lastSize = -1;        // 上次采样的输出大小
    let lastGrowAt = Date.now(); // 上次大小发生增长的时间
    const stopTimer = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
    const settle = (r) => {
      if (settled) return;
      settled = true;
      stopTimer();
      if (watchdog !== null) { clearTimeout(watchdog); watchdog = null; }
      resolve(r);
    };
    const killNow = (why) => {
      if (timedOut) return;
      timedOut = true;
      Log.warn('合并停滞（' + why + '），终止 ffmpeg：' + path.basename(out));
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 忽略 */ } }, 3000);
      if (typeof hard.unref === 'function') hard.unref();
    };
    if (task) {
      task.phase = '合并中';
      const expected = task.expectedBytes || 0;
      timer = setInterval(() => {
        let written = 0;
        try { if (fs.existsSync(out)) written = fs.statSync(out).size; } catch { /* 忽略 */ }
        // 只要文件还在变大就算活着，刷新增长时间；不增长且有进展时保持原时间
        if (written > lastSize + 1024) { lastSize = written; lastGrowAt = Date.now(); }
        else if (lastSize < 0) { lastSize = written; lastGrowAt = Date.now(); }
        const pct = expected > 0 ? Math.floor(written / expected * 100) : 0;
        const next = Math.max(task.progress || 0, Math.min(99, pct));
        task.progress = next;
        // 数据写完、进度顶到 99% 后，ffmpeg 还在做 moov/faststart 收尾（文件大小不再增长），
        // 这里把文案换成「整理索引中」，让用户知道是在收尾而不是卡死。
        if (next >= 99 && task.status === 'running') task.phase = '整理索引中';
        // 连续 N 分钟大小完全不变 → 真卡死。注意 faststart 收尾阶段文件也不增长，
        // 但它只持续几分钟，远小于停滞阈值，不会被误杀。
        if (!timedOut && Date.now() - lastGrowAt >= mergeStallMs()) {
          killNow('输出文件连续 ' + Math.round(mergeStallMs() / 60000) + ' 分钟未增长');
        }
      }, 600);
      // 绝对上限兜底：防止"极慢速写但永远写不完"长期占着串行队列
      watchdog = setTimeout(() => {
        killNow('超过绝对上限 ' + Math.round(mergeHardMs() / 3600000) + ' 小时');
      }, mergeHardMs());
    }
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', (e) => settle({ ok: false, error: 'ffmpeg 运行失败：' + errMsg(e) }));
    child.on('close', (code) => {
      if (timedOut) {
        try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch { /* 忽略半成品 */ }
        settle({ ok: false, error: '合并已自动终止：输出文件长时间未增长（疑似卡死，源文件未删除）。可重试或检查分集' });
        return;
      }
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
  // 合并根可能在首次合并时才创建（尤其 /local 是新挂载的空目录），先建好剧目录
  try { fs.mkdirSync(path.dirname(task.out), { recursive: true }); }
  catch (e) { finish(task, false, '创建合并输出目录失败：' + errMsg(e)); return; }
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

  // 编码探测 + 按需归一化（对标桌面版：问题集才重编码，正常集直接无损 copy）。
  // fast 模式跳过：用户明确要「快速无损」，不重编码；探测失败也不阻断。
  // smart/hq/compat 都探测：各集编码配置不一致时，先把问题集统一成
  // H.264/AAC/时间基 90000 再拼，避免 copy 到 muxer 面前才报 Invalid data。
  let joinedFiles = task._files;   // 默认直接拼原文件
  let normDir = '';
  let plan = null;
  if (task.mode !== 'fast') {
    task.phase = '探测分集编码';
    const infos = [];
    for (let i = 0; i < task._files.length; i++) {
      const p = await probeStream(task._files[i]);
      if (!p.ok) {
        cleanup(listFile);
        finish(task, false, '第 ' + task.indexes[i] + ' 集编码探测失败（' + p.error
          + '）。该分集可能损坏，请删除后重新下载。');
        return;
      }
      let size = 0;
      try { size = fs.statSync(task._files[i]).size; } catch { /* 忽略 */ }
      p.size = size;
      infos.push(p);
    }
    plan = buildMergePlan(infos);
    if (!plan.ok) {
      cleanup(listFile);
      finish(task, false, plan.error);
      return;
    }
    task.plan = {
      video_mode: plan.videoMode, audio_mode: plan.audioMode,
      need_normalize: plan.needNormalize, reasons: plan.reasons,
      notes: plan.notes || [],
    };
    if (plan.needNormalize) {
      Log.warn('分集编码不一致（' + plan.reasons.concat(plan.notes || []).join('、')
        + '），先统一编码再合并：' + path.basename(task.out));
      task.phase = '统一编码';
      const nr = await normalizeAll(task, infos, plan);
      if (!nr.ok) {
        cleanup(listFile);
        if (nr.dir) { try { fs.rmSync(nr.dir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
        finish(task, false, nr.error);
        return;
      }
      normDir = nr.dir;
      joinedFiles = nr.files;
      task.attempt = '统一编码(' + plan.videoMode + '/' + plan.audioMode + ')→copy';
      // 归一化后清单要改用新文件
      const body2 = joinedFiles
        .map((f) => "file '" + f.replace(/'/g, "'\\''") + "'")
        .join('\n') + '\n';
      fs.writeFileSync(listFile, body2, 'utf8');
    }
    task.phase = '合并中';
  }

  // 降级链：copy（无损）→ compat（视频重编码+音频copy）→ videoonly（只保视频）。
  // ★ 归一化后所有集已是同一套编码，必须用 copy 拼接。原实现在这里仍按 compat
  //   再跑一遍 libx264，等于「转码两次」，画质二次损失、耗时翻倍 —— 已修正。
  // 未归一化时若 copy 仍失败（坏帧等），按老逻辑自动降级兜底。
  const firstMode = normDir ? 'copy' : (task.mode === 'compat' ? 'compat' : 'copy');
  let r = await execFfmpeg(listFile, task.out, firstMode, task);
  const tried = [firstMode];

  if (!r.ok && task.mode === 'smart') {
    Log.warn('智能合并的无损拼接失败，自动改用兼容合并：' + r.error);
    task.progress = 0;   // 重编码从头来，进度归零
    r = await execFfmpeg(listFile, task.out, 'compat', task);
    tried.push('compat');
  }
  if (!r.ok && (task.mode === 'smart' || task.mode === 'compat')) {
    // 兼容合并仍失败：多半是音频流参数差异过大，最后只保视频
    Log.warn('兼容合并仍失败，改用仅保留视频（无声音）：' + r.error);
    task.progress = 0;
    r = await execFfmpeg(listFile, task.out, 'videoonly', task);
    tried.push('videoonly');
  }
  const viaVideoOnly = r.ok && tried[tried.length - 1] === 'videoonly';
  task.attempt = tried.length > 1
    ? (task.attempt && task.attempt.indexOf('统一编码') === 0 ? task.attempt + '→' : '')
      + tried.join('→') + (r.ok ? '' : '（均失败）')
    : (task.attempt || (task.mode === 'compat' ? 'compat' : 'copy'));
  // 走到 videoonly，或归一化时音频降级成仅视频，成品都没有声音
  task.no_audio = r.ok && (viaVideoOnly || !!task.norm_no_audio);

  cleanup(listFile);
  // 归一化临时目录：成功/失败都清理，不留垃圾占 NAS 空间
  if (normDir) { try { fs.rmSync(normDir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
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

  // 合并成功后在成片目录写一份 tvshow.nfo（字段沿用下载版，title 追加"（整季合并）"）
  // 只写元数据，失败绝不影响已合成的成片本身。
  if (ok && task.size > 0) {
    try {
      Nfo.writeMergedSeriesNfo(task.srcSeries, path.dirname(task.out));
    } catch (e) {
      Log.warn('写合并版 tvshow.nfo 失败（不影响成片）：' + errMsg(e));
    }
  }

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
  mergeDir,
  listEpisodes,
  start,
  startBatch,
  list,
  get,
  MODES,
};
