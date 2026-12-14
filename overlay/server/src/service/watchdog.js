'use strict';
/**
 * 看门狗：用一个独立 Node 进程守护 API 主进程。
 *
 * 为什么不放主进程里用 setInterval：
 * 主进程「卡死」通常就是事件循环被同步操作占满 —— 它自己的定时器同样不会触发，
 * 把看门狗放同一个事件循环里等于没装。独立进程只做一件事：定期 GET /health；
 * 连续失败就杀掉主进程，由 Docker 的 restart: unless-stopped 把容器拉起来。
 *
 * 两种运行模式（同一个文件）：
 *   1) 主进程侧 start(port) —— spawn 本文件的 --watchdog-monitor 子进程
 *   2) 子进程侧 monitor()   —— 探测循环
 *
 * 启动宽限期：容器刚起时 bootstrap / 上游握手可能较慢，宽限期内不判定。
 * 连续失败阈值：默认 15s × 3 = 45s 无响应才动手，避免短暂负载抖动误杀。
 */
const { spawn } = require('child_process');

const CHILD_FLAG = '--watchdog-monitor';

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function intEnv(name, def) {
  const raw = process.env[name];
  const n = Number.parseInt(raw === undefined ? String(def) : String(raw), 10);
  return Number.isNaN(n) ? def : n;
}

/** HTTP 探测：超时、非 2xx、异常一律算失败。 */
async function probe(url, timeoutMs, fetchFn) {
  const f = fetchFn || globalThis.fetch;
  if (typeof f !== 'function') return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(100, timeoutMs));
  try {
    const res = await f(url, { signal: ctl.signal, cache: 'no-store' });
    return Boolean(res && res.ok);
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 判断 PID 是否还在（signal 0 只探测不发送）。 */
function alive(pid, killFn) {
  try {
    (killFn || ((p, s) => process.kill(p, s)))(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

/**
 * 子进程探测循环。opts 仅用于测试注入，生产由环境变量驱动。
 */
async function monitor(opts) {
  const o = opts || {};
  const cfg = o.cfg || {
    parent: intEnv('HG_WD_PARENT', process.ppid),
    port: intEnv('HG_WD_PORT', 8000),
    intervalMs: intEnv('HG_WD_INTERVAL_MS', 15000),
    timeoutMs: intEnv('HG_WD_TIMEOUT_MS', 5000),
    failLimit: intEnv('HG_WD_FAIL_LIMIT', 3),
    graceMs: intEnv('HG_WD_GRACE_MS', 60000),
  };
  const sleep = o.sleep || defaultSleep;
  const probeFn = o.probe || probe;
  const aliveFn = o.alive || alive;
  const killFn = o.kill || ((pid, sig) => process.kill(pid, sig));
  const exitFn = o.exit || ((code) => process.exit(code));
  const log = o.log || ((...args) => { console.log(...args); });
  const url = 'http://127.0.0.1:' + cfg.port + '/health';
  const started = Date.now();
  let fails = 0;

  log('[看门狗] 启动：守护 PID ' + cfg.parent + '，探测 ' + url
    + '，间隔 ' + cfg.intervalMs + 'ms，宽限 ' + cfg.graceMs + 'ms，阈值 ' + cfg.failLimit);

  for (;;) {
    await sleep(cfg.intervalMs);
    if (o.shouldStop && o.shouldStop()) return { killed: false, fails: fails };

    // 主进程已正常退出：看门狗跟着结束，不留孤儿进程
    if (!aliveFn(cfg.parent, killFn)) {
      log('[看门狗] 主进程已退出，看门狗结束');
      exitFn(0);
      return { killed: false, fails: fails };
    }
    if (Date.now() - started < cfg.graceMs) continue;

    const ok = await probeFn(url, cfg.timeoutMs);
    if (ok) {
      if (fails > 0) log('[看门狗] 服务已恢复');
      fails = 0;
      continue;
    }
    fails++;
    log('[看门狗] /health 探测失败 ' + fails + '/' + cfg.failLimit);
    if (fails < cfg.failLimit) continue;

    // 先礼后兵：给主进程 3 秒收尾，仍在才强杀
    log('[看门狗] 判定服务假死，终止主进程 PID ' + cfg.parent + '，由容器重启策略拉起');
    try { killFn(cfg.parent, 'SIGTERM'); } catch (e) { /* 已退出 */ }
    await sleep(3000);
    if (o.shouldStop && o.shouldStop()) return { killed: true, fails: fails };
    if (aliveFn(cfg.parent, killFn)) {
      try { killFn(cfg.parent, 'SIGKILL'); } catch (e) { /* 已退出 */ }
    }
    exitFn(0);
    return { killed: true, fails: fails };
  }
}

/** 主进程侧：启动看门狗子进程。 */
function start(apiPort) {
  const Config = require('../util/config');
  const Log = require('../util/log');

  if (!Config.bool('runtime.watchdog.enabled', true)) {
    Log.info('[看门狗] 已禁用（runtime.watchdog.enabled=false）');
    return null;
  }

  const port = Number(apiPort) || Config.num('api.port', 8000);
  const env = Object.assign({}, process.env, {
    HG_WD_PARENT: String(process.pid),
    HG_WD_PORT: String(port),
    HG_WD_INTERVAL_MS: String(Math.max(3000, Config.num('runtime.watchdog.interval_s', 15) * 1000)),
    HG_WD_TIMEOUT_MS: String(Math.max(1000, Config.num('runtime.watchdog.timeout_s', 5) * 1000)),
    HG_WD_FAIL_LIMIT: String(Math.max(1, Config.num('runtime.watchdog.fail_limit', 3))),
    HG_WD_GRACE_MS: String(Math.max(0, Config.num('runtime.watchdog.grace_s', 60) * 1000)),
  });

  let child;
  try {
    child = spawn(process.execPath, [__filename, CHILD_FLAG], {
      env: env,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
  } catch (e) {
    Log.warn('[看门狗] 启动失败：' + (e && e.message ? e.message : e));
    return null;
  }
  child.unref(); // 不阻止主进程退出
  child.on('error', (e) => Log.warn('[看门狗] 进程异常：' + (e && e.message ? e.message : e)));
  process.once('exit', () => { try { child.kill('SIGTERM'); } catch (e) { /* 已退出 */ } });

  Log.info('[看门狗] 已启动：每 ' + (Number(env.HG_WD_INTERVAL_MS) / 1000)
    + 's 检查 /health，连续 ' + env.HG_WD_FAIL_LIMIT + ' 次失败重启容器（宽限 '
    + (Number(env.HG_WD_GRACE_MS) / 1000) + 's）');
  return child;
}

if (require.main === module && process.argv.indexOf(CHILD_FLAG) >= 0) {
  Promise.resolve(monitor()).catch((e) => {
    console.error('[看门狗] 致命错误：' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = { start, monitor, probe, alive, intEnv };
