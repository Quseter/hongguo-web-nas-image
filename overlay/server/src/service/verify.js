'use strict';
/**
 * 下载后逐集校验（对标桌面版的 verifyDownloadQuality + verifyDownloadDecode）。
 *
 * 为什么需要：红果分集里偶发坏帧（AAC QMF/SBR 异常、视频 packet 损坏），
 * 网页播放器/手机 App 会宽容跳过、人耳无感，但 ffmpeg 严格解码会整体失败，
 * 问题一路堆到合并才爆（退出码 183/234）。这道工序把坏集挡在「进本地库」之前：
 *   1) ffprobe 读时长/尺寸，确认是有效视频；
 *   2) ffmpeg -xerror 实际解码前 N 秒，任一帧解不开就判坏；
 *   3) 判坏 → 清掉该集的 stream 缓存 → downloadOne 的重试循环会真正重新下载。
 *
 * 两个必须小心的点：
 *   - 只清缓存不够就没用：ensureDecrypted 命中缓存里的坏文件，不清缓存「重下」还是坏的。
 *   - 不能对非标准编码硬解码：下载放行了 ByteVC2(VVC)，镜像内 alpine 的 ffmpeg
 *     多半解不了 VVC，硬校验会把好集误判成坏集。故只对 h264/hevc 做解码校验，
 *     其它编码只做 ffprobe 有效性检查。
 *
 * 全部开关走环境变量（无需改 config.json / compose）：
 *   HONGGUO_DOWNLOAD_VERIFY=0        关掉整个校验（默认开）
 *   HONGGUO_DOWNLOAD_VERIFY_DECODE=0 只做 ffprobe 检查、不做解码（默认开）
 *   HONGGUO_DOWNLOAD_VERIFY_SECONDS=3 解码秒数（默认 3）
 *   HONGGUO_DOWNLOAD_VERIFY_TIMEOUT_MS=30000 单集解码超时（默认 30s）
 */

const fs = require('fs');
const { spawn } = require('child_process');
const Stream = require('./stream');
const { errMsg } = require('../util/common');

/** 环境变量：布尔，'0/false/no/off' 视为关，其余视为开。 */
function envBool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === null || String(v).trim() === '') return def;
  const s = String(v).trim().toLowerCase();
  return !(s === '0' || s === 'false' || s === 'no' || s === 'off');
}

/** 环境变量：正整数，非法回退默认值并钳制到 [min,max]。 */
function envInt(name, def, min, max) {
  const v = process.env[name];
  if (v === undefined || v === null || String(v).trim() === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function verifyEnabled() { return envBool('HONGGUO_DOWNLOAD_VERIFY', true); }
function decodeEnabled() { return envBool('HONGGUO_DOWNLOAD_VERIFY_DECODE', true); }
function decodeSeconds() { return envInt('HONGGUO_DOWNLOAD_VERIFY_SECONDS', 3, 1, 30); }
function decodeTimeoutMs() { return envInt('HONGGUO_DOWNLOAD_VERIFY_TIMEOUT_MS', 30000, 5000, 300000); }

/** ffmpeg / ffprobe 可执行文件：环境变量 > PATH 里的名字。 */
function ffmpegBin() { return process.env.HG_FFMPEG || 'ffmpeg'; }
function ffprobeBin() { return process.env.HG_FFPROBE || 'ffprobe'; }

/** ffprobe 读视频流：codec / 宽 / 高 / 时长。 */
function probeInfo(file) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(ffprobeBin(), [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,width,height:format=duration',
        '-of', 'json', file,
      ], { windowsHide: true });
    } catch (e) { resolve({ ok: false, error: errMsg(e) }); return; }
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    child.stdout.on('data', (c) => { out += String(c); });
    child.on('error', (e) => done({ ok: false, error: errMsg(e) }));
    child.on('close', (code) => {
      if (code !== 0) { done({ ok: false, error: 'ffprobe 退出码 ' + code }); return; }
      try {
        const j = JSON.parse(out);
        const v = (Array.isArray(j.streams) ? j.streams[0] : null) || {};
        done({
          ok: true,
          codec: String(v.codec_name || ''),
          w: Number(v.width) || 0,
          h: Number(v.height) || 0,
          duration: Number((j.format && j.format.duration) || v.duration) || 0,
        });
      } catch (e) { done({ ok: false, error: 'ffprobe 输出解析失败' }); }
    });
  });
}

/** ffmpeg 实际解码前 N 秒（-xerror：遇到第一个错误就退出，正好抓坏帧）。 */
function decodeProbe(file) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpegBin(), [
        '-v', 'error', '-xerror', '-nostdin',
        '-i', file, '-t', String(decodeSeconds()), '-f', 'null', '-',
      ], { windowsHide: true });
    } catch (e) { resolve({ ok: true, skipped: true, reason: 'ffmpeg 无法启动，跳过解码校验' }); return; }
    let err = '', settled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
    }, decodeTimeoutMs());
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    child.stderr.on('data', (c) => { err += String(c); });
    child.on('error', (e) => done({ ok: true, skipped: true, reason: 'ffmpeg 运行异常，跳过：' + errMsg(e) }));
    child.on('close', (code) => {
      if (code === 0) { done({ ok: true, skipped: false, reason: '解码通过' }); return; }
      // 被我们自己的超时杀掉：当作「工具不可用」跳过，而不是判文件坏
      if (code === null) { done({ ok: true, skipped: true, reason: '解码校验超时，跳过' }); return; }
      done({ ok: false, skipped: false, reason: '解码失败（退出码 ' + code + '）'
        + (err.trim() ? '：' + err.trim().slice(0, 200) : '') });
    });
  });
}

/** 清掉某集的 stream 缓存，让下一次 ensureDecrypted 真正重新下载而非命中坏文件。 */
function clearCache(vid) {
  let removed = 0;
  try {
    const p = Stream.cachePaths(String(vid), 'best');
    for (const f of [p.out, p.play, p.raw]) {
      try { if (f && fs.existsSync(f)) { fs.unlinkSync(f); removed++; } } catch { /* 删不掉就跳过 */ }
    }
  } catch { /* 缓存路径算不出来也无所谓 */ }
  return removed;
}

/**
 * 校验一集。返回 {ok, skipped, reason}。
 *   ok=false → 调用方应删掉临时成品、清缓存、重试下载。
 *   ok=true, skipped=true → 校验不适用（关掉了 / 非标准编码 / 工具不可用），放行。
 */
async function verifyEpisode(file, vid) {
  if (!verifyEnabled()) return { ok: true, skipped: true, reason: '校验已关闭' };
  let st = null;
  try { st = fs.statSync(file); } catch (e) { return { ok: false, skipped: false, reason: '文件不存在：' + errMsg(e) }; }
  if (!st.isFile() || st.size <= 0) return { ok: false, skipped: false, reason: '文件为空' };

  const info = await probeInfo(file);
  // ffprobe 读不出 / 无有效尺寸时长：可能是 VVC 等非标准编码（ffprobe 未必认），
  // 一律「跳过」而不是判坏，避免把下载放行的 ByteVC2 好集误杀。
  if (!info.ok || !(info.w > 0 && info.h > 0 && info.duration > 0)) {
    return { ok: true, skipped: true, reason: '非标准编码或无法探测，跳过解码校验'
      + (info.ok ? '' : '（' + info.error + '）') };
  }
  if (!decodeEnabled()) return { ok: true, skipped: true, reason: '解码校验已关闭' };
  // 只有 h264/hevc 用镜像内 ffmpeg 解码校验；VVC/其它编码跳过
  if (['h264', 'hevc'].indexOf(info.codec) < 0) {
    return { ok: true, skipped: true, reason: '编码 ' + info.codec + ' 非标准 H.264/HEVC，跳过解码校验' };
  }
  const dec = await decodeProbe(file);
  if (!dec.ok) return { ok: false, skipped: false, reason: dec.reason };
  return { ok: true, skipped: !!dec.skipped, reason: dec.reason };
}

module.exports = {
  verifyEpisode,
  clearCache,
  probeInfo,
  decodeProbe,
  verifyEnabled,
  decodeEnabled,
};
