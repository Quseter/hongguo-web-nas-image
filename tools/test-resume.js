'use strict';
/**
 * 下载任务持久化 / 自动续下自测（不发真实 HTTP、不调真实 ffmpeg）。
 * 用法：node tools/test-resume.js
 *
 * 覆盖：
 *   1. saveTasks/loadTasks 往返：running→interrupted，retried Map 复原
 *   2. resume 自动续下：已落盘且通过校验的集直接跳过（不重新取流）
 *   3. 坏集：目标文件损坏 → 清缓存 + 删除成品 → 重新下载
 *   4. 老格式任务（无 sel/plan）标记 failed，不崩溃
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// 关闭模块加载时的自动恢复，避免干扰各场景的幂等状态
process.env.HONGGUO_NO_AUTO_RESUME = '1';

const DL_PATH = path.resolve(__dirname, '..', 'overlay', 'server', 'src', 'service', 'download.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-resume-'));
const dataDir = path.join(TMP, 'data');
const dlDir = path.join(TMP, 'downloads');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(dlDir, { recursive: true });

// ---- mock 依赖：在 require download.js 之前装好 ----
const origLoad = Module._load;
const calls = { decrypt: [] };
let validate = (content) => ({ ok: true, skipped: false, reason: 'ok' });

const MOCK = {
  '../util/config': {
    str: (k, d) => (k === 'runtime.data_dir' ? dataDir : d),
    num: (k, d) => d,
    bool: (k, d) => d,
  },
  '../util/log': { info() {}, warn() {}, error() {} },
  '../util/json': {
    obj: () => ({}), optObj: (x) => x, optArr: (x) => (Array.isArray(x) ? x : []),
    optStr: (x, d) => (typeof x === 'string' ? x : d),
  },
  '../util/common': { errMsg: (e) => (e && e.message ? e.message : String(e)) },
  '../core/safeguards': { sleep: async () => {} },
  './client': { getEpisodes: async () => ({ meta: {}, episodes: [] }) },
  './stream': {
    ensureDecrypted: async (vid) => {
      calls.decrypt.push(String(vid));
      const src = path.join(TMP, 'src_' + String(vid) + '.mp4');
      fs.writeFileSync(src, 'GOOD_SOURCE');
      return src;
    },
    cachePaths: () => ({ out: '', play: '', raw: '' }),
  },
  './upstream-guard': { state: () => ({ open: false, openUntil: 0 }), reportOk() {} },
  './nfo': {
    plan: () => ({}),
    episodeName: (p, idx) => 'E' + String(idx).padStart(2, '0') + '.mp4',
    resolveSeason1: async () => ({}), writeSeriesNfo() {}, writeSeasonNfo() {},
  },
  './verify': {
    verifyEpisode: async (file) => validate(fs.readFileSync(file, 'utf8')),
    clearCache: () => {},
  },
};
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(MOCK, request)) return MOCK[request];
  return origLoad.call(this, request, parent, isMain);
};

/** 每个场景重新加载模块，拿到干净的 TASKS 内存表。 */
function freshDL() {
  delete require.cache[require.resolve(DL_PATH)];
  return require(DL_PATH);
}

let pass = 0;
function ok(msg) { pass++; console.log('  ✓ ' + msg); }
function makeTaskFile(tasks) {
  fs.writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify({ v: 1, savedAt: Date.now(), tasks }), 'utf8');
}
function readTaskFile() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
}
function waitForStatus(id, want, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const j = readTaskFile();
        const t = (j.tasks || []).find((x) => x.id === id);
        if (t && t.status === want) return resolve(t);
      } catch (e) { /* 文件可能正在 rename，重试 */ }
      if (Date.now() > deadline) return reject(new Error('等待 ' + id + ' 状态=' + want + ' 超时'));
      setTimeout(tick, 20);
    };
    tick();
  });
}
function baseTask(over) {
  const dir = path.join(dlDir, over && over.name ? over.name : 'default');
  fs.mkdirSync(dir, { recursive: true });
  return Object.assign({
    id: 'dl_test_1', seriesId: 'sid1', title: '测试剧', dir: dir,
    total: 2, done: 0, files: [], failed: [], retried: [[2, 1]],
    status: 'running', error: '', reused: false,
    startedAt: Date.now(), finishedAt: 0, epOffset: 0,
    plan: { base: '测试剧', season: 1, episodeTotal: 2 },
    seriesDir: dir, meta: {}, s1: { sid: 'sid1', meta: {} },
    circuitWaitMs: 0, circuitStop: false,
    sel: [{ index: 1, vid: 'v1' }, { index: 2, vid: 'v2' }],
  }, over || {});
}

async function main() {
  console.log('下载任务持久化 / 自动续下自测');

  // ---- 1. 序列化往返：running→interrupted，retried Map 复原 ----
  {
    const DL = freshDL();
    makeTaskFile([baseTask({ id: 'dl_hist_1', status: 'running' })]);
    const n = DL.loadTasks();
    assert.strictEqual(n, 1);
    const t = DL.get('dl_hist_1');
    assert.strictEqual(t.status, 'interrupted', '落盘时的 running 恢复为 interrupted');
    assert.strictEqual(t.retried instanceof Map, true);
    assert.strictEqual(t.retried.get(2), 1, 'retried Map 内容复原');
    ok('往返：running→interrupted，retried Map 复原');
  }

  // ---- 2. 断点续下：第1集已落盘且通过校验 → 跳过；第2集下载 ----
  {
    const DL = freshDL();
    const t = baseTask({ id: 'dl_resume_ok', name: 'resume_ok' });
    fs.writeFileSync(path.join(t.dir, 'E01.mp4'), 'GOOD_EXISTING');
    makeTaskFile([t]);
    calls.decrypt.length = 0;
    validate = (c) => ({ ok: !String(c).includes('BAD'), skipped: false, reason: 'test' });
    const r = DL.resume();
    const done = await waitForStatus('dl_resume_ok', 'done', 3000);
    assert.strictEqual(r.resumed, 1);
    assert.strictEqual(done.done, 2, '两集都应计入完成（1 跳过 + 1 下载）');
    assert.deepStrictEqual(calls.decrypt, ['v2'], '只应对未落盘的第2集取流');
    ok('断点续下：已落盘好文件跳过，未落盘集补下');
  }

  // ---- 3. 坏集重下：第1集文件坏 → 清缓存删除 → 重新下载 ----
  {
    const DL = freshDL();
    const t = baseTask({ id: 'dl_resume_bad', name: 'resume_bad' });
    fs.writeFileSync(path.join(t.dir, 'E01.mp4'), 'BAD_FRAME');
    makeTaskFile([t]);
    calls.decrypt.length = 0;
    validate = (c) => ({ ok: !String(c).includes('BAD'), skipped: false, reason: 'test' });
    DL.resume();
    const done = await waitForStatus('dl_resume_bad', 'done', 3000);
    assert.strictEqual(done.done, 2);
    assert.deepStrictEqual(calls.decrypt, ['v1', 'v2'], '坏集应清掉后重新取流');
    ok('坏集：清缓存+删成品后重下');
  }

  // ---- 4. 老格式任务：无 sel/plan，标记 failed 不崩溃 ----
  {
    const DL = freshDL();
    const t = baseTask({ id: 'dl_old', name: 'old' });
    delete t.sel; delete t.plan;
    makeTaskFile([t]);
    const r = DL.resume();
    assert.strictEqual(r.resumed, 0);
    const j = readTaskFile();
    const old = j.tasks.find((x) => x.id === 'dl_old');
    assert.strictEqual(old.status, 'failed');
    assert.ok(String(old.error).includes('旧版本'));
    ok('老格式任务：标记 failed，不崩溃');
  }

  console.log('\n全部通过（' + pass + ' 项）');
  Module._load = origLoad;
}

main().catch((e) => {
  Module._load = origLoad;
  console.error('测试失败：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
