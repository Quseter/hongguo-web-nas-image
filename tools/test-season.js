'use strict';
/**
 * 季目录 + NFO 模板 + 已下载扫描的逻辑自测。
 *
 * 用法：node tools/test-season.js [已打补丁的应用根目录]
 * 只在下载根下建自己的 __season_test__ 目录，不碰真实下载。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'hg-v4'));
const DL = path.join(ROOT, '__season_test_download__');
process.env.HONGGUO_DOWNLOAD_DIR = DL;

const Nfo = require(path.join(ROOT, 'server/src/service/nfo.js'));
const Download = require(path.join(ROOT, 'server/src/service/download.js'));

function assert(cond, msg) {
  console.log((cond ? '✓ ' : '✗ ') + msg);
  if (!cond) process.exitCode = 1;
}
function read(file) {
  return fs.readFileSync(file, 'utf8');
}

const META1 = {
  title: '废土黑作坊：从造一级弹开始',
  abstract: '第一季简介：苏默在底层方舟站稳脚跟。',
  status: '完结',
  create_time: 1794653553,
  cover: 'https://example.com/s1.jpg?a=1&b=2',
  category: ['灾难', '末世灾难', '奇幻脑洞'],
  episode_cnt: 3,
};
const META2 = {
  title: '废土黑作坊：从造一级弹开始第二季',
  abstract: '第二季简介：苏默研制二级弹。',
  status: '完结',
  create_time: 1795531035,
  cover: 'https://example.com/s2.jpg',
  category: ['奇幻', '废土'],
  episode_cnt: 3,
};

function clean() {
  fs.rmSync(DL, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true });
  fs.rmSync(path.join(ROOT, '__season_test_tmp__'), { recursive: true, force: true });
}

(async () => {
  clean();

  // ---------- 季识别 ----------
  const p2 = Nfo.plan(META2, '7711747072818416665');
  assert(p2.season === 2, '从「第二季」识别为第 2 季');
  assert(p2.base === '废土黑作坊：从造一级弹开始', '剥掉季后缀得到基础剧名：' + p2.base);
  assert(path.basename(p2.seriesDir) === p2.base, '剧根目录用基础剧名');
  assert(path.basename(p2.seasonDir) === p2.base + ' 第02季', '季目录名：' + path.basename(p2.seasonDir));
  assert(Nfo.episodeName(p2, 3) === p2.base + ' S02E03.mp4', '分集命名：' + Nfo.episodeName(p2, 3));

  const p2b = Nfo.plan({ title: '极品皇太子第2季' }, 'x');
  assert(p2b.season === 2 && p2b.base === '极品皇太子', '阿拉伯数字季号也能识别');

  const p1 = Nfo.plan(META1, '7707978318166903833');
  assert(p1.season === 1 && !p1.explicit, '无季号时按第 1 季');
  assert(path.basename(p1.seasonDir) === p1.base + ' 第01季', '兜底目录为第01季');

  // ---------- 标题尾部标点：同一剧不同季要并进同一个剧根目录 ----------
  const pDash = Nfo.plan({ title: '游戏入侵：全职高手-' }, 'd1');
  const pClean = Nfo.plan({ title: '游戏入侵：全职高手' }, 'd2');
  assert(pDash.base === pClean.base, '尾部连字符被剥掉：' + pDash.base + ' === ' + pClean.base);
  assert(path.dirname(pDash.seriesDir) === path.dirname(pClean.seriesDir)
    && path.basename(pDash.seriesDir) === path.basename(pClean.seriesDir),
    '带/不带尾部标点的同一剧落到同一个剧根目录');
  const pSeasonDash = Nfo.plan({ title: '游戏入侵：全职高手-第二季' }, 'd3');
  assert(pSeasonDash.base === pClean.base && pSeasonDash.season === 2,
    '季号前带尾部标点时也能剥掉并正确识别季号');

  // 下载前用户确认剧名：覆盖上游标题，决定落盘目录
  const pOverride = Nfo.plan(META2, 'dummy', '游戏入侵：全职高手 第2季');
  assert(pOverride.base === pClean.base && pOverride.season === 2,
    '确认剧名覆盖上游标题，季号从确认名里识别');
  assert(path.basename(pOverride.seasonDir) === pClean.base + ' 第02季',
    '确认名与默认名落到同一个季目录');
  const pOverrideStrip = Nfo.plan(META2, 'dummy', '  游戏入侵：全职高手-  ');
  assert(pOverrideStrip.base === pClean.base && pOverrideStrip.season === 1,
    '确认名两端空白与尾部标点一并剥掉，无季号按第1季');

  // 确认季号优先于剧名里识别到的季号；集数偏移只影响分集文件名
  const pSeasonOverride = Nfo.plan(META2, 'dummy', '游戏入侵：全职高手', 2);
  assert(pSeasonOverride.season === 2 && pSeasonOverride.base === pClean.base,
    '单独确认季号：剧名无季号也能落到第02季');
  assert(Nfo.episodeName(pSeasonOverride, 1) === pClean.base + ' S02E01.mp4', '无偏移时 E01');
  assert(Nfo.episodeName(pSeasonOverride, 1, 12) === pClean.base + ' S02E13.mp4', '偏移12：第1集存为 E13');
  assert(Nfo.episodeName(pSeasonOverride, 5, -2) === pClean.base + ' S02E03.mp4', '负偏移：第5集存为 E03');
  assert(path.basename(pSeasonOverride.seasonDir) === pClean.base + ' 第02季', '确认季号写进季目录名');
  assert(pSeasonOverride.seasonTitle === pClean.base + ' 第02季', '确认季号写进 seasonTitle');

  // ---------- 集号按整部剧最大集号补零位数 ----------
  const p120 = Nfo.plan(META2, 'big', '百集剧', 1, 120);
  assert(p120.episodeTotal === 120, '整部剧最大集号进入 plan');
  assert(Nfo.episodeName(p120, 1) === p120.base + ' S01E001.mp4', '120集剧第1集补成三位 E001');
  assert(Nfo.episodeName(p120, 99) === p120.base + ' S01E099.mp4', '第99集补成三位 E099');
  assert(Nfo.episodeName(p120, 120) === p120.base + ' S01E120.mp4', '最大集号 E120 不溢出');
  // 偏移后最大落盘集号变大，位数同步加宽
  assert(Nfo.episodeName(p120, 1, 5) === p120.base + ' S01E006.mp4', '偏移后仍在三位宽度内');
  const p98 = Nfo.plan(META2, 'big2', '百集剧', 1, 98);
  assert(Nfo.episodeName(p98, 1) === p98.base + ' S01E01.mp4', '98集剧保持两位 E01');
  assert(Nfo.episodeName(p98, 1, 3) === p98.base + ' S01E004.mp4',
    '98集剧正偏移3后最大101，位数自动升到三位');
  const pSmall = Nfo.plan({ title: '小剧', episode_cnt: 12 }, 's');
  assert(Nfo.episodeName(pSmall, 7) === pSmall.base + ' S01E07.mp4', '12集剧保持两位 E07');
  // 整部剧最大集号来自 meta.episode_cnt（未显式传 episodeTotal 时）
  const pMetaBig = Nfo.plan({ title: '大剧', episode_cnt: 150 }, 'm');
  assert(pMetaBig.episodeTotal === 150 && Nfo.episodeName(pMetaBig, 8) === pMetaBig.base + ' S01E008.mp4',
    '未传集号时从 meta.episode_cnt 取最大集号补零');

  // ---------- 两个 NFO 模板 ----------
  Nfo.writeSeriesNfo(p2.seriesDir, META1, '7707978318166903833', [p2.seasonDir]);
  Nfo.writeSeasonNfo(p2.seasonDir, META2, p2);
  Nfo.writeEpisode(p2.seasonDir, { index: 3, title: '第3集', duration: 120, vid: 'v3', cover: '' }, META2, p2);

  const tv = read(path.join(p2.seriesDir, 'tvshow.nfo'));
  assert(tv.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<tvshow>'), 'tvshow.nfo 声明与根标签对齐模板');
  assert(tv.includes('<title>废土黑作坊：从造一级弹开始</title>'), 'tvshow.nfo 标题不带季后缀');
  assert(tv.includes(META1.abstract), 'tvshow.nfo 的 plot 取第一季简介');
  assert(!tv.includes(META2.abstract), 'tvshow.nfo 不含第二季简介');
  assert(tv.includes('<status>完结</status>'), 'tvshow.nfo 有 status');
  assert(tv.includes('<genre>灾难</genre>') && tv.includes('<genre>末世灾难</genre>'), 'tvshow.nfo 每个 genre 一行');
  assert(tv.includes('<thumb>https://example.com/s1.jpg?a=1&amp;b=2</thumb>'), 'thumb 里的 & 已转义');
  assert(tv.includes('<uniqueid type="hongguo">7707978318166903833</uniqueid>'), 'uniqueid 用第一季 id');
  assert(tv.includes('<season>-1</season>\n  <episode>-1</episode>'), 'season/episode 固定 -1');

  const sn = read(path.join(p2.seasonDir, 'season.nfo'));
  assert(sn.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<season>'), 'season.nfo 声明与根标签对齐模板');
  assert(sn.indexOf('<plot>') < sn.indexOf('<title>'), 'season.nfo 字段顺序：plot 在 title 前');
  assert(sn.includes(META2.abstract), 'season.nfo 的 plot 是当前季简介');
  assert(sn.includes('<title>第02季</title>'), 'season.nfo 标题统一补零、不带剧名');
  assert(/<premiered>\d{4}-\d{2}-\d{2}<\/premiered>/.test(sn), 'season.nfo premiered 格式正确');
  assert(sn.includes('<releasedate>'), 'season.nfo 有 releasedate');
  assert(sn.includes('<seasonnumber>2</seasonnumber>'), 'season.nfo seasonnumber=2');

  // 无季号的剧也要在 season.nfo 里写 第01季（写到下载根之外，避免污染扫描用例）
  const tmpSeason = path.join(ROOT, '__season_test_tmp__');
  Nfo.writeSeasonNfo(tmpSeason, META1, p1);
  const sn1 = read(path.join(tmpSeason, 'season.nfo'));
  assert(sn1.includes('<title>第01季</title>'), '无季号时 season.nfo 标题写第01季');

  const epNfo = read(path.join(p2.seasonDir, Nfo.episodeNfoName(p2, 3)));
  assert(epNfo.includes('<season>2</season>\n  <episode>3</episode>'), '单集 nfo 写入季号与集号');

  // ---------- 已下载扫描 ----------
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(p2.seasonDir, Nfo.episodeName(p2, n)), Buffer.alloc(1024 * n, 1));
  }
  const scan = Download.scanFiles();
  assert(scan.series.length === 1, '扫到 1 个季目录分组');
  const row = scan.series[0];
  assert(row.name === path.basename(p2.seriesDir) + '/' + path.basename(p2.seasonDir), 'name 是两级相对路径');
  assert(row.display.indexOf('第02季') > 0, 'display 显示季号');
  assert(row.season === 2 && row.count === 3, '季号与集数正确');
  assert(row.has_tvshow_nfo && row.has_season_nfo, 'tvshow.nfo / season.nfo 都被识别');
  assert(row.files[0].name === p2.base + ' S02E01.mp4', '分集文件名进入扫描结果');
  assert(row.files[1].cover.indexOf('s1.jpg') > 0, '无单集 nfo 时封面回退到 tvshow.nfo');

  // ---------- 删除 ----------
  Download.deleteFiles(row.name, 2);
  assert(!fs.existsSync(path.join(p2.seasonDir, Nfo.episodeName(p2, 2))), '删单集会删 mp4');
  assert(!fs.existsSync(path.join(p2.seasonDir, Nfo.episodeNfoName(p2, 2))), '删单集会删同名 nfo');
  let threw = false;
  try { Download.deleteFiles('../../etc', null); } catch (e) { threw = true; }
  assert(threw, '删除接口拒绝越界路径');
  Download.deleteFiles(row.name, null);
  assert(!fs.existsSync(p2.seasonDir), '删整季只删季目录');
  assert(fs.existsSync(p2.seriesDir), '删整季不会删掉剧根目录的 tvshow.nfo');

  // 第一季不需要联网查
  const s1 = await Nfo.resolveSeason1('7707978318166903833', META1, p1);
  assert(s1.meta === META1, '当前就是第一季时直接复用 meta');

  // ---------- 顺序下载 / 限流 / 不再写单集 nfo ----------
  const dlSrc = read(path.join(ROOT, 'server/src/service/download.js'));
  assert(!/Nfo\.writeEpisode\(/.test(dlSrc), '下载流程不再写单集 nfo');
  assert(/function enqueue\(/.test(dlSrc) && /const LIMITS = \{/.test(dlSrc), '全局队列与节流设置已注入');
  assert(/async function start\(seriesId, startEp, endEp, confirm\)/.test(dlSrc), 'start 接受确认对象');
  assert(/Nfo\.plan\(meta, sid, nameOverride, seasonOverride, lastIdx\)/.test(dlSrc), '确认剧名+季号+整剧最大集号进入季目录规划');
  assert(/Nfo\.episodeName\(t\.plan, idx, t\.epOffset\)/.test(dlSrc), '集数偏移应用到了分集命名');
  const srvSrc = read(path.join(ROOT, 'server/src/server.js'));
  assert(/Download\.start\(sid, startEp, endEp, confirm\)/.test(srvSrc), '接口把确认信息传给下载服务');
  assert(/payload\.offset/.test(srvSrc) && /payload\.season/.test(srvSrc), '接口读取季号与偏移');

  // ---------- 确认弹窗：剧名不含季号 + 播放器两条下载路径也弹窗 ----------
  const pagesSrc = read(path.join(ROOT, 'web/hg-pages.js'));
  assert(/function stripSeasonSuffix\(/.test(pagesSrc), '前端有剥掉剧名季号的工具函数');
  assert(/input\.value = stripSeasonSuffix\(proposed\)/.test(pagesSrc), '剧名输入框默认不含季号');
  assert(/function askDownloadConfirm\(/.test(pagesSrc), '暴露 Promise 版确认窗给播放器');
  assert(/askDownloadConfirm: askDownloadConfirm/.test(pagesSrc), '确认窗挂到 window.__hgPages');
  assert(/if \(onCancel\) onCancel\(\)/.test(pagesSrc), '取消确认窗会通知调用方');
  const appSrc = read(path.join(ROOT, 'web/app.js'));
  assert(/async function startDownload\(\)/.test(appSrc), '播放器「开始下载」改为 async');
  assert((appSrc.match(/window\.__hgPages\.askDownloadConfirm\(ctx\.title/g) || []).length === 2,
    '播放器两条下载路径都调用确认窗');
  assert(/Object\.assign\(\{ series_id: ctx\.seriesId, start: lo, end: hi \}, dlConfirm/.test(appSrc)
    && /Object\.assign\(\{ series_id: ctx\.seriesId, start: ep, end: ep \}, dlConfirm/.test(appSrc),
    '播放器提交时带上确认的剧名/季号/偏移');
  const def = Download.settings();
  assert(def.sequential === true && def.interval_ms === 500, '默认顺序下载 + 500ms 集间隔');
  const changed = Download.updateSettings({ sequential: false, concurrency: 3, interval_ms: 800 });
  assert(changed.sequential === false && changed.concurrency === 3 && changed.interval_ms === 800,
    '节流设置可运行时修改');
  let bad = false;
  try { Download.updateSettings({ concurrency: 99 }); } catch (e) { bad = true; }
  assert(bad, '非法并发值被拒绝');
  Download.updateSettings({ sequential: true, concurrency: 1, interval_ms: 500 });

  clean();
  console.log('\n' + (process.exitCode ? '有用例失败' : '全部通过'));
})();
