'use strict';
/**
 * 统一日志输出与环境变量读取。
 * 输出格式：yyyy-MM-dd HH:mm:ss [INFO|WARN] msg
 *
 * 【NAS 定制】在原 stdout/stderr 输出之外，额外把日志落盘到挂载目录，
 * 方便在极空间文件管理里直接查看、排错（容器 stdout 在极空间里读不到）：
 *   默认路径：<HONGGUO_DATA_DIR>/logs/app.log  （镜像内 /data/logs/app.log，
 *             对应 NAS 上项目目录 data/logs/app.log）
 *   可用 HONGGUO_LOG_FILE 直接指定完整路径；HONGGUO_LOG_DIR 指定目录。
 *   自动轮转：超过 HONGGUO_LOG_MAX_MB（默认 5）时轮转为 app.1.log 等，
 *   最多保留 HONGGUO_LOG_KEEP（默认 3）份。
 *   HONGGUO_LOG_FILE=0 或 off 可关闭落盘。
 *
 * 铁律：落盘失败一律静默忽略，绝不影响日志的 stdout 输出，更不能影响主流程。
 * 本模块被 config 等最早加载，禁止 require('./config') 以免循环依赖。
 */

const fs = require('fs');
const path = require('path');

function two(n) { return String(n).padStart(2, '0'); }

function ts() {
  const d = new Date();
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} `
    + `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/* ───────── 落盘日志 ───────── */

function envRaw(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return null;
  const t = String(v).trim();
  return t === '' ? null : t;
}

function logEnabled() {
  const v = envRaw('HONGGUO_LOG_FILE');
  if (v && /^(0|false|off|no)$/i.test(v)) return false;
  return true;
}

/** 解析日志文件绝对路径；返回 null 表示不落盘。 */
function logFilePath() {
  if (!logEnabled()) return null;
  const explicit = envRaw('HONGGUO_LOG_FILE');
  if (explicit && !/^(0|false|off|no)$/i.test(explicit)) {
    try { return path.resolve(explicit); } catch { return null; }
  }
  const dir = envRaw('HONGGUO_LOG_DIR')
    || envRaw('HONGGUO_DATA_DIR')
    || '/data';
  try {
    return path.resolve(dir, 'logs', 'app.log');
  } catch { return null; }
}

let cachedPath = undefined;      // undefined=未算过；null=不落盘；string=路径
let dirReady = false;            // 目录是否已确保存在
let rotCheckedAt = 0;            // 上次轮转检查时间（节流，避免每次写都 stat）

function maxBytes() {
  const v = envRaw('HONGGUO_LOG_MAX_MB');
  const n = v ? Number(v) : 5;
  return (Number.isFinite(n) && n > 0 ? n : 5) * 1024 * 1024;
}

function keepCount() {
  const v = envRaw('HONGGUO_LOG_KEEP');
  const n = v ? Number(v) : 3;
  return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.trunc(n))) : 3;
}

/** 轮转：app.log -> app.1.log -> app.2.log ... 最多 keep 份。 */
function rotate(file) {
  try {
    if (!fs.existsSync(file)) return;
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < maxBytes()) return;
    const keep = keepCount();
    // 先删最老的一份，再依次后移
    try { const oldest = file.replace(/\.log$/, '.' + keep + '.log'); if (fs.existsSync(oldest)) fs.unlinkSync(oldest); } catch { /* 忽略 */ }
    for (let i = keep - 1; i >= 1; i--) {
      const from = file.replace(/\.log$/, '.' + i + '.log');
      const to = file.replace(/\.log$/, '.' + (i + 1) + '.log');
      try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* 忽略 */ }
    }
    fs.renameSync(file, file.replace(/\.log$/, '.1.log'));
  } catch { /* 轮转失败也忽略，最多是文件继续变大 */ }
}

/** 把一行日志追加到文件，全程吞异常。 */
function appendDisk(line) {
  try {
    if (cachedPath === undefined) cachedPath = logFilePath();
    if (!cachedPath) return;
    const file = cachedPath;
    if (!dirReady) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      dirReady = true;
    }
    // 轮转检查节流：最多每 5 秒 stat 一次，避免高频日志下反复 stat
    const now = Date.now();
    if (now - rotCheckedAt > 5000) { rotate(file); rotCheckedAt = now; }
    fs.appendFileSync(file, line + '\n');
  } catch { /* 落盘失败绝不影响主流程 */ }
}

function line(isWarn, msg) {
  return `${ts()} [${isWarn ? 'WARN' : 'INFO'}] ${msg}`;
}

function write(stream, msg, isWarn) {
  const s = line(isWarn, msg);
  stream.write(s + '\n');
  appendDisk(s);
}

function info(msg) { write(process.stdout, msg, false); }
function warn(msg) { write(process.stdout, msg, true); }
function error(msg, t) {
  const s = line(true, msg);
  process.stderr.write(s + '\n');
  appendDisk(s);
  if (t) {
    const stack = t.stack ? t.stack : String(t);
    process.stderr.write(stack + '\n');
    appendDisk(stack);
  }
}

/**
 * 读取配置项：环境变量优先，空字符串视为未设置（等价于 process.env.X || default）。
 */
function env(name, def = null) {
  const v = process.env[name];
  if (v === undefined || v === null) return def;
  const t = String(v).trim();
  return t === '' ? def : t;
}

function envInt(name, def = 0) {
  const v = env(name, null);
  if (v === null) return def;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? def : n;
}

module.exports = { env, envInt, info, warn, error };
