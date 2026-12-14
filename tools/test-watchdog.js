'use strict';
/**
 * 看门狗自测：全部用注入依赖，不发真实 HTTP、不杀真实进程。
 * 用法：node tools/test-watchdog.js
 */
const assert = require('assert');
const path = require('path');

const WD = require(path.resolve(__dirname, '..', 'overlay', 'server', 'src', 'service', 'watchdog.js'));

let pass = 0;
function ok(msg) { pass++; console.log('  ✓ ' + msg); }

async function main() {
  console.log('看门狗自测');

  // 1. probe：2xx 成功，非 2xx / 抛错 / 无 fetch 都算失败
  assert.strictEqual(await WD.probe('http://x/health', 1000, async () => ({ ok: true })), true);
  ok('probe：2xx 判成功');
  assert.strictEqual(await WD.probe('http://x/health', 1000, async () => ({ ok: false, status: 500 })), false);
  ok('probe：非 2xx 判失败');
  assert.strictEqual(await WD.probe('http://x/health', 1000, async () => { throw new Error('ECONNREFUSED'); }), false);
  ok('probe：抛异常判失败');
  assert.strictEqual(await WD.probe('http://x/health', 1000, null), false);
  ok('probe：无 fetch 判失败');

  // 2. alive：signal 0 在、EPERM 视为在、ESRCH 视为不在
  assert.strictEqual(WD.alive(1, () => {}), true);
  assert.strictEqual(WD.alive(999, () => { const e = new Error('no'); e.code = 'EPERM'; throw e; }), true);
  assert.strictEqual(WD.alive(999, () => { const e = new Error('no'); e.code = 'ESRCH'; throw e; }), false);
  ok('alive：PID 存活判定');

  // 3. 连续失败达到阈值 → SIGTERM，3 秒后仍活 → SIGKILL → exit
  {
    const signals = [];
    let exits = [];
    let tick = 0;
    const results = [false, false, false];
    const r = await WD.monitor({
      cfg: { parent: 4242, port: 8000, intervalMs: 1, timeoutMs: 1, failLimit: 3, graceMs: 0 },
      sleep: async () => { tick++; },
      probe: async () => results[Math.min(tick - 1, 2)],
      kill: (pid, sig) => { signals.push(sig); },
      alive: () => true,
      exit: (c) => { exits.push(c); },
      log: () => {},
    });
    assert.deepStrictEqual(r, { killed: true, fails: 3 });
    assert.deepStrictEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.deepStrictEqual(exits, [0]);
    ok('阈值触发：SIGTERM → 3s 后 SIGKILL → 退出');
  }

  // 4. 探测恢复会清零失败计数，不杀进程（失败2 → 成功 → 失败1 → 成功）
  {
    let tick = 0;
    const seq = [false, false, true, false, true, true, true, true];
    const signals = [];
    let stop = false;
    const r = await WD.monitor({
      cfg: { parent: 1, port: 8000, intervalMs: 1, timeoutMs: 1, failLimit: 3, graceMs: 0 },
      sleep: async () => { tick++; if (tick >= seq.length) stop = true; },
      probe: async () => seq[Math.min(tick - 1, seq.length - 1)],
      kill: (pid, sig) => { signals.push(sig); },
      alive: () => true,
      exit: () => {},
      log: () => {},
      shouldStop: () => stop,
    });
    assert.strictEqual(r.killed, false);
    assert.strictEqual(r.fails, 0);
    assert.deepStrictEqual(signals, []);
    ok('恢复重置：失败计数清零，不误杀');
  }

  // 5. 宽限期内不判定
  {
    let now = 0;
    const signals = [];
    let stop = false;
    let tick = 0;
    await WD.monitor({
      cfg: { parent: 1, port: 8000, intervalMs: 1, timeoutMs: 1, failLimit: 1, graceMs: 100 },
      sleep: async () => { tick++; now = tick; if (tick >= 5) stop = true; },
      probe: async () => false,
      kill: (pid, sig) => { signals.push(sig); },
      alive: () => true,
      exit: () => {},
      log: () => {},
      shouldStop: () => stop,
    });
    assert.deepStrictEqual(signals, []);
    ok('宽限期：启动初期不判定假死');
  }

  // 6. 主进程已退出 → 看门狗自行退出，不误杀别人
  {
    const signals = [];
    const exits = [];
    await WD.monitor({
      cfg: { parent: 9999, port: 8000, intervalMs: 1, timeoutMs: 1, failLimit: 1, graceMs: 0 },
      sleep: async () => {},
      probe: async () => false,
      kill: (pid, sig) => { signals.push(sig); },
      alive: () => false,
      exit: (c) => { exits.push(c); },
      log: () => {},
    });
    assert.deepStrictEqual(signals, []);
    assert.deepStrictEqual(exits, [0]);
    ok('父进程退出：看门狗自行结束');
  }

  // 7. intEnv：非法值回落默认
  {
    process.env.HG_WD_TEST_N = 'abc';
    assert.strictEqual(WD.intEnv('HG_WD_TEST_N', 15), 15);
    process.env.HG_WD_TEST_N = '7';
    assert.strictEqual(WD.intEnv('HG_WD_TEST_N', 15), 7);
    delete process.env.HG_WD_TEST_N;
    ok('intEnv：非法值回落默认');
  }

  console.log('全部通过：' + pass + ' 项');
}

main().catch((e) => { console.error(e); process.exit(1); });
