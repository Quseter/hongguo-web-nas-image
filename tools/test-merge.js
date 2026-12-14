'use strict';
/**
 * merge.js 的逻辑自测：不依赖真 ffmpeg，把 child_process.spawn 换成假实现。
 *
 * 用法：node tools/test-merge.js [已打补丁的应用根目录]
 *      应用根目录需要已有 server/config/config.json（决定下载根）。
 *
 * 覆盖：季目录两级路径、SxxExx 文件名、旧「第N集」文件名兼容、清单生成、
 *      输出命名、任务状态流转、清单清理、越界拦截、集数不足拒绝、并发拒绝、
 *      失败清理半成品。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'hg-v4'));

/** 假 ffmpeg：-version 直接成功；合并时把清单内容写进输出文件。 */
let lastArgs = null;
let exitCode = 0;
let fakeLow = false;
let failFirstN = 0;   // smart 降级测试：前 N 次合并调用失败，之后成功
let mergeCalls = 0;
cp.spawn = function (bin, args) {
  lastArgs = args;
  const { EventEmitter } = require('events');
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setImmediate(() => {
    if (args[0] === '-version') {
      child.stdout.emit('data', (String(bin).includes('ffprobe') ? 'ffprobe version 6.1.1-fake\n'
        : 'ffmpeg version 6.1.1-fake Copyright\n'));
      child.emit('close', 0);
      return;
    }
    if (String(bin).includes('ffprobe')) {
      // hq 模式读分辨率：默认返回 1920x1080，可用 fakeLow 模拟低清
      child.stdout.emit('data', fakeLow ? '640x360\n' : '1920x1080\n');
      child.emit('close', 0);
      return;
    }
    const listFile = args[args.indexOf('-i') + 1];
    const out = args[args.length - 1];
    const body = fs.readFileSync(listFile, 'utf8');
    const code = failFirstN > 0 ? (mergeCalls++ < failFirstN ? 1 : 0) : exitCode;
    if (code === 0) fs.writeFileSync(out, 'MERGED\n' + body);
    child.emit('close', code);
  });
  return child;
};

const Merge = require(path.join(ROOT, 'server/src/service/merge.js'));

// 下载根必须问 merge.js 自己（它读的是目标应用的 config.json），不能写死
const DL = Merge.downloadDir();
const SERIES_NAME = '__merge_test__';
const SEASON_NAME = '__merge_test__ 第01季';
const DIR_NAME = SERIES_NAME + '/' + SEASON_NAME;
const SERIES = path.join(DL, SERIES_NAME);
const SEASON = path.join(SERIES, SEASON_NAME);
const STRAY = path.join(DL, '__merge_test_stray__.txt');
const OUT_NAME = SEASON_NAME + ' 全3集.mp4';

/** 只清理本测试自己造的东西，绝不动下载根（那里可能有真实下载的成品）。 */
function reset() {
  fs.rmSync(SERIES, { recursive: true, force: true });
  try { fs.rmSync(STRAY, { force: true }); } catch { /* 忽略 */ }
  fs.mkdirSync(SEASON, { recursive: true });
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(SEASON, `__merge_test__ S01E0${n}.mp4`), Buffer.alloc(1024 * n, 1));
  }
  // 一个不该被当成季目录的东西
  fs.writeFileSync(STRAY, 'x');
}

function assert(cond, msg) {
  console.log((cond ? '✓ ' : '✗ ') + msg);
  if (!cond) process.exitCode = 1;
}

(async () => {
  reset();

  const probe = await Merge.probe();
  assert(probe.ok && probe.version === '6.1.1-fake', 'probe 能识别 ffmpeg 版本');

  // 目录越界
  for (const bad of ['../..', 'a/b/c', 'a/../b', '', '..']) {
    let threw = false;
    try { Merge.listEpisodes(bad); } catch (e) { threw = true; }
    assert(threw, '拒绝非法目录名：' + JSON.stringify(bad));
  }
  let threw = false;
  try { Merge.listEpisodes('不存在的剧'); } catch (e) { threw = true; }
  assert(threw, '拒绝不存在的目录');

  const info = Merge.listEpisodes(DIR_NAME);
  assert(info.episodes.length === 3, '季目录扫到 3 集');
  assert(info.episodes[0].index === 1 && info.episodes[2].index === 3, '按集号升序');
  assert(info.episodes[0].name === '__merge_test__ S01E01.mp4', '识别 SxxExx 文件名');

  // 全部合并
  const t = Merge.start(DIR_NAME, null);
  assert(t.status === 'running', '发起后状态为 running');
  assert(t.count === 3, '合并 3 集');
  await new Promise((r) => setTimeout(r, 60));
  const done = Merge.get(t.id);
  assert(done.status === 'done', '合并完成');
  assert(done.out_name === OUT_NAME, '输出文件名：' + done.out_name);
  assert(fs.existsSync(path.join(SEASON, OUT_NAME)), '输出文件已生成');
  const body = fs.readFileSync(path.join(SEASON, OUT_NAME), 'utf8');
  assert(body.includes('S01E01.mp4') && body.includes('S01E03.mp4'), '清单包含全部三集');
  const leftovers = fs.readdirSync(SEASON).filter((f) => f.startsWith('.merge-'));
  assert(leftovers.length === 0, '临时清单已清理');
  assert(lastArgs.includes('-c') && lastArgs[lastArgs.indexOf('-c') + 1] === 'copy', '使用 -c copy 不重编码');

  // 同一目录并发合并：先发一个不等待，立刻再发一个应当被拒
  const first = Merge.start(DIR_NAME, [1, 2]);
  let dup = false;
  try { Merge.start(DIR_NAME, [1, 2]); } catch (e) { dup = /已有合并任务/.test(e.message); }
  assert(dup, '同一季目录并发合并被拒绝');
  await new Promise((r) => setTimeout(r, 60));
  assert(Merge.get(first.id).status === 'done', '第一个合并任务正常完成');

  // 指定集号
  const t2 = Merge.start(DIR_NAME, [1, 3]);
  await new Promise((r) => setTimeout(r, 60));
  const d2 = Merge.get(t2.id);
  assert(d2.status === 'done' && d2.count === 2, '只合并勾选的 2 集');
  assert(d2.out_name === SEASON_NAME + ' 全2集.mp4', '输出名带集数：' + d2.out_name);

  // 非法集号
  let bad = false;
  try { Merge.start(DIR_NAME, [1, 99]); } catch (e) { bad = /未下载/.test(e.message); }
  assert(bad, '拒绝包含未下载集的选择');

  // 不足两集
  let few = false;
  try { Merge.start(DIR_NAME, [1]); } catch (e) { few = /至少需要两集/.test(e.message); }
  assert(few, '拒绝只选一集');

  // ffmpeg 失败时清理半成品
  exitCode = 1;
  const t3 = Merge.start(DIR_NAME, [1, 2]);
  await new Promise((r) => setTimeout(r, 60));
  const d3 = Merge.get(t3.id);
  assert(d3.status === 'failed', 'ffmpeg 非零退出 → failed');
  assert(/退出码 1/.test(d3.error), '错误信息带退出码');
  assert(!fs.existsSync(path.join(SEASON, SEASON_NAME + ' 全2集.mp4')), '失败时删除半成品');
  exitCode = 0;

  // 旧结构：剧根目录直接放「第N集.mp4」仍可合并
  const legacy = path.join(DL, '__merge_test_legacy__');
  fs.rmSync(legacy, { recursive: true, force: true });
  fs.mkdirSync(legacy, { recursive: true });
  for (const n of [1, 2]) fs.writeFileSync(path.join(legacy, `第${n}集.mp4`), Buffer.alloc(512, 2));
  const oldInfo = Merge.listEpisodes('__merge_test_legacy__');
  assert(oldInfo.episodes.length === 2, '兼容旧「第N集.mp4」结构');
  fs.rmSync(legacy, { recursive: true, force: true });

  // 列表
  const list = Merge.list();
  assert(list.length >= 3, '任务列表可查（' + list.length + ' 条）');
  assert(list[0].started_at >= list[list.length - 1].started_at, '按开始时间倒序');

  /* ---------- 四种模式 + 合并后删源 ---------- */
  reset();

  // fast：显式无损
  const fFast = Merge.start(DIR_NAME, null, { mode: 'fast' });
  await new Promise((r) => setTimeout(r, 60));
  assert(Merge.get(fFast.id).status === 'done' && Merge.get(fFast.id).mode === 'fast', 'fast 模式完成');
  assert(lastArgs.includes('-c') && lastArgs[lastArgs.indexOf('-c') + 1] === 'copy', 'fast 用 -c copy');

  // hq：全部 1080P 时无损合并
  const fHq = Merge.start(DIR_NAME, null, { mode: 'hq' });
  await new Promise((r) => setTimeout(r, 60));
  const dHq = Merge.get(fHq.id);
  assert(dHq.status === 'done' && dHq.mode === 'hq', 'hq 模式（全 1080P）完成');
  assert(dHq.attempt === 'hq→copy', 'hq 用无损拼接并记录实际方式');

  // hq：低清分集必须拒绝
  reset();
  fakeLow = true;
  const fLow = Merge.start(DIR_NAME, null, { mode: 'hq' });
  await new Promise((r) => setTimeout(r, 60));
  const dLow = Merge.get(fLow.id);
  assert(dLow.status === 'failed' && /1080P/.test(dLow.error), 'hq 拒绝低清分集并给出提示');
  assert(/改用「快速合并」或「兼容合并」/.test(dLow.error), 'hq 失败提示给出替代方案');
  fakeLow = false;

  // compat：转码 H.264/AAC
  const fCompat = Merge.start(DIR_NAME, null, { mode: 'compat' });
  await new Promise((r) => setTimeout(r, 60));
  assert(Merge.get(fCompat.id).status === 'done' && Merge.get(fCompat.id).mode === 'compat', 'compat 模式完成');
  assert(lastArgs.includes('libx264') && lastArgs.includes('aac'), 'compat 用 H.264/AAC 重编码');

  // smart 降级：无损第一次失败 → 自动 compat 重试
  reset();
  failFirstN = 1;
  mergeCalls = 0;
  const fSmart = Merge.start(DIR_NAME, null, { mode: 'smart' });
  await new Promise((r) => setTimeout(r, 80));
  failFirstN = 0;
  const dSmart = Merge.get(fSmart.id);
  assert(dSmart.status === 'done' && dSmart.attempt === 'smart→compat', 'smart 无损失败后自动降级 compat');

  // delete_after：成功才删源，失败不删
  reset();
  const srcBefore = fs.readdirSync(SEASON).filter((f) => /S01E\d+\.mp4$/.test(f)).length;
  assert(srcBefore === 3, '删源测试前有 3 集源文件');
  const fDel = Merge.start(DIR_NAME, null, { mode: 'fast', delete_after: true });
  await new Promise((r) => setTimeout(r, 60));
  const dDel = Merge.get(fDel.id);
  assert(dDel.status === 'done' && dDel.delete_after === true, 'delete_after 任务完成');
  const srcAfter = fs.readdirSync(SEASON).filter((f) => /S01E\d+\.mp4$/.test(f)).length;
  assert(srcAfter === 0 && dDel.deleted_sources >= 3, '删除全部已合并源分集');

  reset();
  exitCode = 1;
  const fNoDel = Merge.start(DIR_NAME, null, { mode: 'fast', delete_after: true });
  await new Promise((r) => setTimeout(r, 60));
  const dNoDel = Merge.get(fNoDel.id);
  const srcKept = fs.readdirSync(SEASON).filter((f) => /S01E\d+\.mp4$/.test(f)).length;
  assert(dNoDel.status === 'failed' && srcKept === 3, '合并失败时保留源分集（不误删）');
  exitCode = 0;

  // 未知模式退回 smart
  const fUnknown = Merge.start(DIR_NAME, null, { mode: 'not-a-mode' });
  await new Promise((r) => setTimeout(r, 60));
  assert(Merge.get(fUnknown.id).mode === 'smart', '未知模式退回 smart');

  console.log('\n' + (process.exitCode ? '有用例失败' : '全部通过'));
})();
