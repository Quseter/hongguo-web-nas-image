'use strict';
/**
 * 下载成品的配套元数据（.nfo）与季目录规划。
 *
 * 目录结构（用户指定）：
 *   <下载根>/<剧名>/tvshow.nfo
 *   <下载根>/<剧名>/poster.jpg
 *   <下载根>/<剧名>/<剧名 第NN季>/season.nfo
 *   <下载根>/<剧名>/<剧名 第NN季>/<剧名 SxxExx.mp4
 *   <下载根>/<剧名>/<剧名 第NN季>/<剧名 SxxExx.nfo
 *
 * 剧名带「第N季 / 第N部 / (N) / Season N」时用该季号；否则一律按第 01 季处理。
 * tvshow.nfo 的字段（尤其 <plot> / <uniqueid> / <thumb> / <genre>）取**第一季**的
 * 元数据；season.nfo 取当前季。第一季本身直接复用当前 meta，不额外发请求。
 *
 * NFO 字段与缩进严格照用户提供的两个模板，媒体库可直接刮削。
 *
 * 写文件一律「先写 .part 再改名」；任何异常向上抛，由 download.js 降级为一条 WARN ——
 * 元数据写不进去绝不能影响视频落盘。
 */

const fs = require('fs');
const path = require('path');

const Config = require('../util/config');
const SeasonUtil = require('../util/season');
const Client = require('./client');

const SERIES_FILE = 'tvshow.nfo';
const SEASON_FILE = 'season.nfo';
const POSTER_FILE = 'poster.jpg';

/** 封面抓取超时（毫秒）。元数据是锦上添花，不值得为它卡住下载流程。 */
const POSTER_TIMEOUT_MS = 10000;

/** 第一季查询缓存：同一剧多次下载不必反复搜上游。 */
const S1_CACHE = new Map();

/** XML 文本转义。 */
function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 取字符串字段；非字符串/对象一律视作空。 */
function s(o, k) {
  if (o === null || o === undefined) return '';
  const v = o[k];
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return '';
  return String(v).trim();
}

/** 取数组字段；非数组一律视作空数组。 */
function arr(o, k) {
  if (o === null || o === undefined) return [];
  const v = o[k];
  return Array.isArray(v) ? v : [];
}

/** 生成一个标签；值为空则整行省略，避免出现 <plot></plot> 这种空壳。 */
function tag(name, value) {
  const v = value === null || value === undefined ? '' : String(value).trim();
  return v === '' ? '' : '  <' + name + '>' + esc(v) + '</' + name + '>\n';
}

/** 原子写文本。 */
function writeAtomic(file, text) {
  const tmp = file + '.part';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 从**原始剧名**尾部剥掉季修饰词，保留原字符。
 * 上游 parseSeason 走 NFKC，会把全角冒号「：」变成半角，随后被 sanitize 成下划线；
 * 季号判断仍交给它，基础名这里单独取，既准确又不改剧名原貌。
 */
const SEASON_SUFFIX_RE = /(?:第)?[一二三四五六七八九十百零两\d]+[季部]$|[（(](?:第)?[一二三四五六七八九十百零两\d]+[）)]$|season\d+$/i;

/**
 * 剧名结尾的噪声标点。上游同一部剧不同季常常只差一个尾部符号
 * （如「游戏入侵：全职高手」与「游戏入侵：全职高手-」），不剥掉就会
 * 被当成两部剧、落进两个剧根目录。只清结尾，保留剧名中间的标点。
 */
const TAIL_PUNCT_RE = /[\s._\-—–~～:：,，.。、;；!！?？…]+$/;

function stripTailPunct(v) {
  return String(v === null || v === undefined ? '' : v).replace(TAIL_PUNCT_RE, '').trim();
}

function rawBaseTitle(title, parsed) {
  const raw = String(title === null || title === undefined ? '' : title).trim();
  if (!parsed.explicit) return stripTailPunct(raw) || raw;
  const m = SEASON_SUFFIX_RE.exec(raw);
  const base = m === null ? parsed.base : raw.slice(0, m.index);
  return stripTailPunct(base) || raw;
}

/** 两位补零（季号按 01、02 … 命名）。 */
function pad2(n) {
  return padN(n, 2);
}

/** 按指定宽度补零；宽度由整部剧的最大集号决定，保证同一部剧位数一致。 */
function padN(n, width) {
  const v = Number(n);
  const num = Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
  const w = Number.isInteger(width) && width > 0 ? width : 2;
  return String(num).padStart(w, '0');
}

/** 集号宽度：至少两位；最大落盘集号超过两位时按实际位数补零。 */
function episodeWidth(maxEpisode) {
  const max = Math.max(1, Math.trunc(Number(maxEpisode) || 0));
  return Math.max(2, String(max).length);
}

/** 下载根目录：与 download.js 完全同构。 */
function downloadDir() {
  const d = Config.str('runtime.download.dir', 'download');
  return path.isAbsolute(d) ? path.resolve(d) : path.resolve(__dirname, '..', '..', '..', d);
}

/** 剧名做文件名安全化，再剥掉首尾点与空格（Windows 下 "abc." 非法）。 */
function safeName(title, seriesId) {
  let name = stripTailPunct(Client.sanitize(String(title === null || title === undefined ? '' : title)));
  if (name === '') name = stripTailPunct(Client.sanitize(String(seriesId === null || seriesId === undefined ? '' : seriesId)));
  return name === '' ? '未命名' : name;
}

/**
 * 规划一次下载的全部路径与命名。
 *
 * @param {object|null} meta Client.getEpisodes 的 meta
 * @param {string|number} seriesId 剧 id
 * @param {string} titleOverride 用户在下载前确认过的剧名（可带第N季），空串表示用上游标题
 * @param {number} seasonOverride 用户确认的季号，null/0 表示从剧名里识别
 * @param {number|string} episodeTotal 整部剧最大集号，决定分集 E 的补零位数
 * @returns {{base:string, season:number, explicit:boolean, seasonTitle:string,
 *            seriesDir:string, seasonDir:string, episodeTotal:number}}
 */
function plan(meta, seriesId, titleOverride, seasonOverride, episodeTotal) {
  const m = meta === null || meta === undefined ? {} : meta;
  const override = String(titleOverride === null || titleOverride === undefined ? '' : titleOverride).trim();
  const rawTitle = override || s(m, 'title') || String(seriesId === null || seriesId === undefined ? '' : seriesId);
  const parsed = SeasonUtil.parseSeason(rawTitle);
  // 用户确认的季号优先；否则从剧名里识别；都没写就当第一季（兜底目录「剧名 第01季」）
  let season = parsed.explicit && parsed.season >= 1 && parsed.season <= 99 ? parsed.season : 1;
  if (seasonOverride !== null && seasonOverride !== undefined && seasonOverride !== '') {
    const so = Number(seasonOverride);
    if (Number.isInteger(so) && so >= 1 && so <= 99) season = so;
  }
  const base = safeName(rawBaseTitle(rawTitle, parsed) || rawTitle, seriesId);
  const root = downloadDir();
  const seriesDir = path.join(root, base);
  const seasonDirName = base + ' 第' + pad2(season) + '季';
  // 整部剧最大集号：优先用传入值，其次 meta.episode_cnt，兜底 0（按两位补零）
  let total = Number(episodeTotal);
  if (!Number.isFinite(total) || total <= 0) total = Number(s(m, 'episode_cnt'));
  if (!Number.isFinite(total) || total < 0) total = 0;
  return {
    base: base,
    season: season,
    // 季号统一补零两位（第01季），season.nfo 的 <title> 也用这一写法
    seasonTitle: base + ' 第' + pad2(season) + '季',
    seriesDir: seriesDir,
    seasonDir: path.join(seriesDir, seasonDirName),
    seasonDirName: seasonDirName,
    episodeTotal: Math.floor(total),
    explicit: parsed.explicit,
  };
}

/** 分集视频名：<剧名> SxxExx.mp4；E 的位数按整部剧最大集号补齐（至少两位） */
function episodeName(p, index, offset) {
  const o = offset === null || offset === undefined ? 0 : Number(offset);
  const n = Number(index) + (Number.isFinite(o) ? o : 0);
  // 位数按「最大集号 + 偏移」算：偏移为正时最大落盘集号会变大，位数也要跟着加
  const maxN = Math.max(1, (Number(p && p.episodeTotal) || 0) + (Number.isFinite(o) ? o : 0));
  const width = Math.max(2, String(Math.floor(maxN)).length);
  const v = Math.floor(n);
  const ep = String(v > 0 ? v : 1).padStart(width, '0');
  return p.base + ' S' + pad2(p.season) + 'E' + ep + '.mp4';
}

/** 分集元数据名：与视频同名，只换扩展名。 */
function episodeNfoName(p, index) {
  return episodeName(p, index).replace(/\.mp4$/i, '.nfo');
}

/**
 * 找第一季的 meta。
 * 当前就是第 1 季（或没写季号）时直接用当前 meta，零额外请求。
 * 其余情况复用上游 findOtherSeasons（同剧不同季搜索）拿第一季 sid，
 * 再取一次详情；找不到时退回当前 meta，绝不因为查不到而卡住下载。
 */
async function resolveSeason1(seriesId, meta, p) {
  const m = meta === null || meta === undefined ? {} : meta;
  const sid = String(seriesId === null || seriesId === undefined ? '' : seriesId);
  if (!p.explicit || p.season === 1) return { sid: sid, meta: m };

  const cacheKey = p.base + '\u0000' + sid;
  if (S1_CACHE.has(cacheKey)) return S1_CACHE.get(cacheKey);

  let first = null;
  try {
    const info = await Client.findOtherSeasons(sid, s(m, 'title'), s(m, 'copyright'), true);
    const cands = (info && info.seasons || []).filter((x) => Number(x.season) === 1);
    cands.sort((a, b) => Number(b.score) - Number(a.score));
    if (cands.length > 0) first = cands[0];
  } catch (e) { /* 搜索失败走下面的兜底 */ }

  if (first === null) {
    try {
      const kw = SeasonUtil.seasonKeyword(p.base) || p.base;
      const list = await Client.search(kw, 20);
      const want = SeasonUtil.normalizeTitle(p.base);
      for (const raw of list) {
        if (raw === null || typeof raw !== 'object') continue;
        const parsed = SeasonUtil.parseSeason(s(raw, 'title'));
        if (parsed.season !== 1) continue;
        if (SeasonUtil.normalizeTitle(parsed.base) !== want) continue;
        first = { series_id: raw.series_id };
        break;
      }
    } catch (e) { /* 静默兜底 */ }
  }

  let out = { sid: sid, meta: m };
  if (first !== null && s(first, 'series_id') !== '') {
    try {
      const detail = await Client.getEpisodes(String(first.series_id));
      const fm = detail === null || detail === undefined ? null : detail.meta;
      if (fm !== null && typeof fm === 'object' && Object.keys(fm).length > 0) {
        out = { sid: String(first.series_id), meta: fm };
      }
    } catch (e) { /* 查不到第一季详情就用当前剧 */ }
  }
  S1_CACHE.set(cacheKey, out);
  return out;
}

/** 上游 create_time 归一化成 YYYY-MM-DD；识别不了就返回空串。 */
function dateOf(createTime) {
  const n = Number(createTime);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n < 1e11 ? n * 1000 : n;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 时长（秒）-> 分钟（整数，至少 1）。 */
function minutesOf(duration) {
  const n = Number(duration);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.round(n / 60));
}

/**
 * 写剧集级 tvshow.nfo（字段取自第一季）。
 * extraDirs：同时把 poster.jpg 复制一份到这些目录（季目录也要能显示封面）。
 */
function writeSeriesNfo(dir, meta, seriesId, extraDirs) {
  const m = meta === null || meta === undefined ? {} : meta;
  const sid = String(seriesId === null || seriesId === undefined ? '' : seriesId);
  const title = s(m, 'title') || sid;

  let x = '<?xml version="1.0" encoding="utf-8"?>\n<tvshow>\n';
  x += tag('title', title);
  x += tag('plot', s(m, 'abstract'));
  x += tag('status', s(m, 'status'));
  const premiered = dateOf(m.create_time);
  x += tag('premiered', premiered);
  x += tag('year', premiered === '' ? '' : premiered.slice(0, 4));
  for (const g of arr(m, 'category')) {
    if (typeof g === 'string') x += tag('genre', g);
  }
  x += tag('thumb', s(m, 'cover'));
  if (sid !== '') x += '  <uniqueid type="hongguo">' + esc(sid) + '</uniqueid>\n';
  x += '  <season>-1</season>\n';
  x += '  <episode>-1</episode>\n';
  x += '</tvshow>\n';

  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, SERIES_FILE), x);

  const dirs = [dir].concat(Array.isArray(extraDirs) ? extraDirs : []);
  savePoster(dirs, s(m, 'cover')).catch(() => { /* 静默放弃 */ });
}

/**
 * 写「整季合并」成品的 tvshow.nfo 到合并目录（/local/<剧名>/）。
 *
 * 规则（用户指定）：
 *   - 字段与下载目录里已有的 tvshow.nfo 完全一致（直接从那份文件复制）
 *   - 只把 <title> 改成「原标题（整季合并）」；已带后缀则保持原样（幂等，重复合并不会变成"合并合并"）
 *   - 每个合并剧目录只放这一个 nfo（tvshow.nfo），不放 season.nfo / 单集 nfo
 *   - 顺带把剧根 poster.jpg 复制过去，媒体库才有封面（不是 nfo，不受"只要一个 nfo"限制）
 *
 * @param {string} srcSeriesDir 下载目录下的剧根（含 tvshow.nfo / poster.jpg）
 * @param {string} destSeriesDir 合并目录下的剧根（/local/<剧名>）
 * @returns {boolean} 是否成功写入
 */
const MERGED_TITLE_SUFFIX = '（整季合并）';
function writeMergedSeriesNfo(srcSeriesDir, destSeriesDir) {
  const src = String(srcSeriesDir === null || srcSeriesDir === undefined ? '' : srcSeriesDir);
  const dst = String(destSeriesDir === null || destSeriesDir === undefined ? '' : destSeriesDir);
  if (dst === '') throw new Error('合并输出目录为空');

  let xml = '';
  try {
    const f = path.join(src, SERIES_FILE);
    if (src !== '' && fs.existsSync(f) && fs.statSync(f).size > 0) {
      xml = fs.readFileSync(f, 'utf8');
    }
  } catch (e) { xml = ''; }

  if (xml !== '') {
    // 只改 title 那一行，其余字段原样保留 —— 保证与下载版 tvshow.nfo 一致
    xml = xml.replace(/<title>([\s\S]*?)<\/title>/, function (whole, inner) {
      const raw = String(inner).trim();
      return raw.indexOf(MERGED_TITLE_SUFFIX) >= 0 ? whole
        : '<title>' + raw + MERGED_TITLE_SUFFIX + '</title>';
    });
    // 极端情况：源 nfo 恰好没有 title，补一个
    if (xml.indexOf('<title>') < 0) {
      xml = xml.replace('<tvshow>', '<tvshow>\n  <title>' + esc(MERGED_TITLE_SUFFIX) + '</title>');
    }
  } else {
    // 老版本下载目录没有 tvshow.nfo：用剧目录名兜底，至少让合并目录有 nfo
    let name = src === '' ? '' : path.basename(src);
    if (name.trim() === '') name = path.basename(dst);
    xml = '<?xml version="1.0" encoding="utf-8"?>\n<tvshow>\n'
      + tag('title', name + MERGED_TITLE_SUFFIX)
      + '</tvshow>\n';
  }

  fs.mkdirSync(dst, { recursive: true });
  writeAtomic(path.join(dst, SERIES_FILE), xml);

  // 封面同步：从下载剧根复制 poster.jpg 到合并剧根（已有则不覆盖）
  try {
    const srcPoster = path.join(src, POSTER_FILE);
    if (src !== '' && fs.existsSync(srcPoster) && fs.statSync(srcPoster).size > 0) {
      copyPoster(srcPoster, [dst]);
    }
  } catch (e) { /* 静默 */ }
  return true;
}

/**
 * 写季级 season.nfo（字段取自当前季）并把当季封面存到季目录。
 * thumb 与季目录海报都用「当季」meta.cover，而不是第一季的封面：
 * 同一部剧不同季海报不同，季目录要显示自己那一季的图。
 */
function writeSeasonNfo(dir, meta, p) {
  const m = meta === null || meta === undefined ? {} : meta;
  const premiered = dateOf(m.create_time);
  const cover = s(m, 'cover');

  let x = '<?xml version="1.0" encoding="utf-8"?>\n<season>\n';
  x += tag('plot', s(m, 'abstract'));
  x += tag('title', '第' + pad2(p.season) + '季');
  x += tag('premiered', premiered);
  x += tag('releasedate', premiered);
  x += tag('year', premiered === '' ? '' : premiered.slice(0, 4));
  x += '  <seasonnumber>' + p.season + '</seasonnumber>\n';
  x += tag('thumb', cover);
  x += '</season>\n';

  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, SEASON_FILE), x);

  // 季目录海报用当季封面并强制覆盖（旧目录里可能是第一季封面，必须换掉）。
  // savePoster 内部已吞异常，抓不到不影响 nfo/下载。
  savePoster([dir], cover, true).catch(() => { /* 静默放弃 */ });
}

/**
 * 写单集 nfo，文件名与视频同名（<剧名> SxxExx.nfo），媒体库才能配对。
 */
function writeEpisode(dir, ep, meta, p) {
  if (ep === null || ep === undefined) return;
  const idx = Number(ep.index) || 0;
  if (idx <= 0) return;
  const m = meta === null || meta === undefined ? {} : meta;

  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<episodedetails>\n';
  x += tag('title', s(ep, 'title') || ('第' + idx + '集'));
  x += tag('showtitle', p.seasonTitle);
  x += '  <season>' + p.season + '</season>\n';
  x += '  <episode>' + idx + '</episode>\n';
  x += tag('plot', s(m, 'abstract'));
  const mins = minutesOf(ep.duration);
  if (mins > 0) x += '  <runtime>' + mins + '</runtime>\n';
  x += tag('thumb', s(ep, 'cover') || s(m, 'cover'));
  const vid = s(ep, 'vid');
  if (vid !== '') x += '  <uniqueid type="hongguo">' + esc(vid) + '</uniqueid>\n';
  x += '</episodedetails>\n';

  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, episodeNfoName(p, idx)), x);
}

/**
 * 抓封面存成 poster.jpg（可写多份）。
 * 只接受图片响应；非 2xx、非图片、超时或体积过大都直接放弃。
 * 已有 poster.jpg 时不重复抓（避免每次任务都打一次上游图床）；
 * force=true 时忽略已存在文件强制重抓（季目录换当季封面用）。
 */
async function savePoster(dirs, url, force) {
  if (url === '' || !/^https?:\/\//i.test(url)) return;
  const targets = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  if (targets.length === 0) return;

  const first = path.join(targets[0], POSTER_FILE);
  if (!force) {
    try {
      if (fs.existsSync(first) && fs.statSync(first).size > 0) {
        copyPoster(first, targets.slice(1));
        return;
      }
    } catch (e) {
      return;
    }
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), POSTER_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: {
        'User-Agent': 'hongguo-web/1.0',
        Accept: 'image/*,*/*;q=0.8',
      },
    });
    if (!res.ok) return;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct !== '' && !ct.startsWith('image/')) return;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 8 * 1024 * 1024) return;
    for (const d of targets) {
      try {
        fs.mkdirSync(d, { recursive: true });
        const dest = path.join(d, POSTER_FILE);
        const tmp = dest + '.part';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dest);
      } catch (e) { /* 某个目录写不进去不影响其它 */ }
    }
  } finally {
    clearTimeout(timer);
  }
}

/** 已有封面时复制到季目录，避免重复抓图床。 */
function copyPoster(src, dirs) {
  for (const d of dirs) {
    try {
      const dest = path.join(d, POSTER_FILE);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) continue;
      fs.mkdirSync(d, { recursive: true });
      fs.copyFileSync(src, dest);
    } catch (e) { /* 静默 */ }
  }
}

/** 兼容旧调用名。 */
const writeSeries = writeSeriesNfo;

module.exports = {
  plan,
  episodeName,
  episodeNfoName,
  resolveSeason1,
  writeSeriesNfo,
  writeSeasonNfo,
  writeMergedSeriesNfo,
  writeEpisode,
  writeSeries,
  savePoster,
  downloadDir,
  SERIES_FILE,
  SEASON_FILE,
  POSTER_FILE,
};
