/* 侧栏整页：搜索与下载 / 观看记录 / 收藏与入库 / 下载管理 / 红果账号
 *
 * 与 app.js 的关系：只读 window.__hg 桥，不改上游任何状态。
 *   - 播放、历史、收藏的读写全部走 app.js 自己的 LIB 与 openSeries；
 *   - 搜索、分享解析、下载管理走同一套 api()（自动带 api_key）；
 *   - 页头由 hg-skin.js 的 setPage / ops 接管。
 *
 * 上游没有的能力不假装有：
 *   - 红果账号登录 / APP 观看记录 / 官方收藏夹 —— 上游无账号体系，账号页只展示本地链路密钥；
 *   - 上新日历 —— 上游只有「今天上新」，收藏页用「今天上新」代替。
 */
(function () {
  'use strict';

  var SK = window.__hgSkin;
  var timer = null;      // 下载管理页的轮询定时器
  var current = '';      // 当前打开的整页 key

  /* ================= 本机记录 → NAS 持久化 =================
   * app.js 的 LIB（播放历史/收藏）与本站的拉黑/搜索历史都存在 localStorage，
   * 清浏览器数据就丢。这里做双向同步：
   *   - 拦截 localStorage 写：hg_history / hg_fav / hg_block / hg_search_hist
   *     变化后防抖 POST 到后端，落盘到 NAS 的 data_dir/library.json；
   *   - 启动时 GET /library：NAS 有数据就用它覆盖本地（换设备也能恢复）；
   *     NAS 为空但本地有数据（首次部署）就把本地推上去，不丢老记录。
   * 同步层对上层完全透明——LIB 的同步 API 与播放器逻辑都不用改。
   */
  var LIB_SYNC_KEYS = {
    hg_history: 'history', hg_fav: 'fav', hg_block: 'block', hg_search_hist: 'search_hist'
  };
  var libSyncTimer = null;
  var libSyncDirty = {};     // kind -> 最新数组
  var libSyncApplying = false; // 应用 NAS 数据时为真，避免写回循环

  function libApiPost(kind, list) {
    var b = window.__hg;
    if (!b || !b.api) return;
    var payload = {};
    payload[kind] = list;
    try {
      b.api('/library', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': b.apiKey() },
        body: JSON.stringify(payload),
      }).catch(function () { /* 同步失败不影响本机使用 */ });
    } catch (e) { /* 忽略 */ }
  }

  function libSyncSchedule(kind, list) {
    libSyncDirty[kind] = list;
    if (libSyncTimer !== null) clearTimeout(libSyncTimer);
    libSyncTimer = setTimeout(function () {
      libSyncTimer = null;
      var dirty = libSyncDirty;
      libSyncDirty = {};
      Object.keys(dirty).forEach(function (k) { libApiPost(k, dirty[k]); });
    }, 600);
  }

  // 拦截 localStorage.setItem：只对 4 个记录键做同步
  (function hookStorage() {
    var rawSet = Storage.prototype.setItem;
    var rawRemove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k, v) {
      rawSet.call(this, k, v);
      if (libSyncApplying || !LIB_SYNC_KEYS[k]) return;
      try {
        var arr = JSON.parse(v);
        if (Array.isArray(arr)) libSyncSchedule(LIB_SYNC_KEYS[k], arr);
      } catch (e) { /* 非 JSON，忽略 */ }
    };
    Storage.prototype.removeItem = function (k) {
      rawRemove.call(this, k);
      if (libSyncApplying || !LIB_SYNC_KEYS[k]) return;
      libSyncSchedule(LIB_SYNC_KEYS[k], []);
    };
  })();

  /** 启动同步：NAS 为准；NAS 空而本地有数据则把本地推上去。 */
  function libSyncStart() {
    var b = window.__hg;
    if (!b || !b.api) return;
    b.api('/library').then(function (data) {
      if (!data || typeof data !== 'object') return;
      var kinds = ['history', 'fav', 'block', 'search_hist'];
      var keyOf = { history: 'hg_history', fav: 'hg_fav', block: 'hg_block', search_hist: 'hg_search_hist' };
      var nasHas = kinds.some(function (k) { return Array.isArray(data[k]) && data[k].length > 0; });
      var localHas = kinds.some(function (k) {
        try { var a = JSON.parse(localStorage.getItem(keyOf[k]) || '[]'); return Array.isArray(a) && a.length > 0; }
        catch (e) { return false; }
      });
      if (nasHas) {
        // NAS 权威：覆盖本地
        libSyncApplying = true;
        try {
          kinds.forEach(function (k) {
            if (Array.isArray(data[k])) localStorage.setItem(keyOf[k], JSON.stringify(data[k]));
          });
        } finally { libSyncApplying = false; }
        // 让 LIB 的内存态也失效，read() 会重新从 localStorage 解析
        if (b.LIB && b.LIB._mem) { b.LIB._mem.history = []; b.LIB._mem.fav = []; }
        window.dispatchEvent(new CustomEvent('hg-library-synced'));
      } else if (!nasHas && localHas) {
        // 首次部署：把浏览器里的老记录整体推到 NAS
        var all = {};
        kinds.forEach(function (k) {
          try { all[k] = JSON.parse(localStorage.getItem(keyOf[k]) || '[]'); }
          catch (e) { all[k] = []; }
        });
        b.api('/library', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': b.apiKey() },
          body: JSON.stringify(all),
        }).catch(function () {});
      }
    }).catch(function () { /* 服务不可用时不阻塞页面 */ });
  }

  // 记录被外部同步覆盖后，若正停在历史/收藏页则重绘
  window.addEventListener('hg-library-synced', function () {
    if (current === 'history') renderHistory($('view'));
    else if (current === 'fav') renderFav($('view'));
  });

  /* ---------- 小工具 ---------- */

  function $(id) { return document.getElementById(id); }

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function bridge() { return window.__hg || null; }

  /**
   * POST JSON。注意 api() 的 opts.headers 是「整体替换」而不是合并，
   * 所以必须把 content-type 与 x-api-key 一起写全，否则请求体没有类型、密钥头也丢了。
   */
  async function callJson(path, payload) {
    var b = bridge();
    return b.api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': b.apiKey() },
      body: JSON.stringify(payload),
    });
  }

  function fmtSize(n) {
    var v = Number(n) || 0;
    if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
    return v + ' B';
  }

  function fmtTime(ms) {
    var t = Number(ms) || 0;
    if (!t) return '';
    var d = new Date(t);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /** 封面走 app.js 同一个 /img 代理（后端处理 HEIC 与域名白名单）。 */
  function coverHtml(url, title) {
    if (!url) return '<div class="ph">' + esc(title || '无封面') + '</div>';
    return '<img loading="lazy" src="/img?url=' + encodeURIComponent(url)
      + '" alt="' + esc(title || '') + '">';
  }

  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  /**
   * 侧栏高亮。
 * btn 是被点击的那个按钮：优先只点亮实际被点的那个；没有 btn（程序化打开）时退回第一项。
   */
  function markSide(key, btn) {
    if (!SK || !SK.sideItems) return;
    var items = SK.sideItems();
    var first = null;
    Array.prototype.forEach.call(items, function (b) {
      var hit = b.getAttribute('data-page') === key;
      if (hit && !first) first = b;
      b.classList.remove('on');
    });
    var target = btn || first;
    if (target) target.classList.add('on');
    // 上游 4 个 tab 的 active 由 app.js 自己管，这里只负责把整页的高亮让出来
    Array.prototype.forEach.call(document.querySelectorAll('.hgs-side .tab'), function (t) {
      t.classList.remove('active');
    });
  }

  /* ---------- 入口 ---------- */

  function open(key, tab, btn) {
    var b = bridge();
    if (!b || !SK) return;
    stopTimer();
    current = key;
    SK.setOwned(true);
    markSide(key, btn);
    var view = $('view');
    if (!view) return;
    view.innerHTML = '<div class="loading">加载中…</div>';
    SK.clearOps();

    if (key === 'search') renderSearch(view);
    else if (key === 'history') renderHistory(view);
    else if (key === 'fav') renderFav(view);
    else if (key === 'dl') renderDl(view, tab || 'tasks');
    else if (key === 'account') renderAccount(view);
    else if (key === 'shake') renderShake(view);
    else SK.setPage('home');
  }

  /* ================= 搜索与下载 ================= */

  var HIST_KEY = 'hg_search_hist';
  var HIST_MAX = 12;

  function readHist() {
    try {
      var arr = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(function (x) { return typeof x === 'string' && x; }) : [];
    } catch (e) { return []; }
  }

  function pushHist(q) {
    var list = readHist().filter(function (x) { return x !== q; });
    list.unshift(q);
    list = list.slice(0, HIST_MAX);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
    return list;
  }

  function delHist(q) {
    var list = readHist().filter(function (x) { return x !== q; });
    try { localStorage.setItem(HIST_KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
    return list;
  }

  function clearHist() {
    try { localStorage.removeItem(HIST_KEY); } catch (e) { /* 忽略 */ }
  }

  var searchMode = 'q';        // q | link
  var searchSort = 'rel';      // rel | hot | eps
  var searchWord = '';
  var searchItems = [];
  var searchOffset = 0;
  var searchHasMore = false;
  var detailCtx = null;

  function fmtDur(sec) {
    var n = Number(sec) || 0;
    var m = Math.floor(n / 60);
    var s = n % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /** 搜索结果卡：横向小卡（封面在左），点开是整页剧集详情，不是弹窗。 */
  function resultCardHtml(it) {
    var cat = Array.isArray(it.tags) && it.tags.length
      ? it.tags.slice(0, 2).join(' · ')
      : String(it.category || '').split('/').filter(Boolean).slice(0, 2).join(' · ');
    return ''
      + '<button type="button" class="hgp-res"'
      + ' data-sid="' + esc(it.series_id) + '"'
      + ' data-title="' + esc(it.title) + '"'
      + ' data-cp="' + esc(it.copyright || '') + '">'
      + '  <span class="hgp-res-cover">' + coverHtml(it.cover, it.title) + '</span>'
      + '  <span class="hgp-res-main">'
      + '    <span class="hgp-res-title">' + esc(it.title || '未命名') + '</span>'
      + '    <span class="hgp-res-meta">红果 · 共 ' + (Number(it.episode_cnt) || 0) + ' 集</span>'
      + '    <span class="hgp-res-tags">' + esc(cat || '短剧') + '</span>'
      + '  </span>'
      + '</button>';
  }

  /** 上游 /search 没有 sort 参数：热度 / 集数在本地对已取回结果排序，不伪造服务端能力。 */
  function sortedItems() {
    var list = searchItems.slice();
    if (searchSort === 'hot') {
      list.sort(function (a, b) { return (Number(b.play_cnt) || 0) - (Number(a.play_cnt) || 0); });
    } else if (searchSort === 'eps') {
      list.sort(function (a, b) { return (Number(b.episode_cnt) || 0) - (Number(a.episode_cnt) || 0); });
    }
    return list;
  }

  function paintResults() {
    var box = $('hgpResult');
    if (!box || !searchWord || !searchItems.length) return;
    var list = sortedItems();
    box.innerHTML = ''
      + '<div class="hgp-sec-head"><h2>搜索「' + esc(searchWord) + '」</h2>'
      + '<span class="muted">找到 ' + list.length + ' 部相关短剧'
      + (searchHasMore ? '，还可加载更多' : '') + '</span></div>'
      + '<div class="hgp-res-grid">' + list.map(resultCardHtml).join('') + '</div>'
      + '<div class="hgp-more-wrap"><button type="button" class="hgs-btn" id="hgpMore"'
      + (searchHasMore ? '' : ' hidden') + '>加载更多</button></div>';
    var m = $('hgpMore');
    if (m) m.addEventListener('click', loadMore);
  }

  async function loadMore() {
    var b = bridge();
    var btn = $('hgpMore');
    if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
    try {
      var j = await b.api('/search?q=' + encodeURIComponent(searchWord)
        + '&limit=30&offset=' + searchOffset);
      var items = j.results || [];
      var known = {};
      searchItems.forEach(function (x) { known[String(x.series_id)] = 1; });
      items.forEach(function (x) { if (!known[String(x.series_id)]) searchItems.push(x); });
      searchOffset = Number(j.next_offset) || (searchOffset + items.length);
      searchHasMore = !!j.has_more;
      paintResults();
    } catch (e) {
      b.toast('加载失败：' + ((e && e.message) || e));
      if (btn) { btn.disabled = false; btn.textContent = '加载更多'; }
    }
  }

  async function doSearch(word) {
    var b = bridge();
    var box = $('hgpResult');
    if (!box) return;
    searchWord = word;
    searchItems = [];
    searchOffset = 0;
    searchHasMore = false;
    box.innerHTML = '<div class="hgp-sec-head"><h2>搜索「' + esc(word) + '」</h2></div>'
      + '<div class="loading">搜索中…</div>';
    b.setStatus('搜索「' + word + '」…');
    try {
      var j = await b.api('/search?q=' + encodeURIComponent(word) + '&limit=30');
      searchItems = j.results || [];
      searchOffset = Number(j.next_offset) || searchItems.length;
      searchHasMore = !!j.has_more;
      if (!searchItems.length) {
        box.innerHTML = '<div class="hgp-sec-head"><h2>搜索「' + esc(word) + '」</h2></div>'
          + emptyHtml('🔍', '没有找到「' + word + '」', '换个关键词，或粘贴红果分享文案试试。');
        b.setStatus('搜索完成 · 0 个结果', 'ok');
        return;
      }
      paintResults();
      b.setStatus('搜索完成 · ' + searchItems.length + ' 个结果', 'ok');
    } catch (e) {
      box.innerHTML = '<div class="hgp-sec-head"><h2>搜索「' + esc(word) + '」</h2></div>'
        + emptyHtml('⚠️', '搜索失败', (e && e.message) || String(e));
      b.setStatus('出错：' + ((e && e.message) || e), 'err');
    }
  }

  function renderSearch(view) {
    SK.setPage('searchPage');
    current = 'search';
    SK.clearOps();
    view.innerHTML = ''
      + '<div class="hgp hgp-search">'
      + '  <div class="hgp-tabs hgp-main-tabs" id="hgpModes">'
      + '    <button type="button" class="hgp-tab' + (searchMode === 'q' ? ' on' : '') + '" data-mode="q">🔍 搜索短剧</button>'
      + '    <button type="button" class="hgp-tab' + (searchMode === 'link' ? ' on' : '') + '" data-mode="link">🔗 粘贴链接或 ID</button>'
      + '  </div>'
      + '  <div class="hgp-card hgp-search-card">'
      + '    <div class="hgp-pane"' + (searchMode === 'q' ? '' : ' hidden') + ' id="hgpPaneQ">'
      + '      <div class="hgp-sec-title">'
      + '        <span>🔍 搜索短剧</span>'
      + '        <span class="hgp-sel-row">'
      + '          <label>来源 <select class="hgs-select" disabled><option>红果</option></select></label>'
      + '          <label>排序 <select class="hgs-select" id="hgpSort">'
      + '            <option value="rel"' + (searchSort === 'rel' ? ' selected' : '') + '>相关度</option>'
      + '            <option value="hot"' + (searchSort === 'hot' ? ' selected' : '') + '>最高热度</option>'
      + '            <option value="eps"' + (searchSort === 'eps' ? ' selected' : '') + '>最多集数</option>'
      + '          </select></label>'
      + '        </span>'
      + '      </div>'
      + '      <div class="hgp-big-search">'
      + '        <input id="hgpQ" class="hgp-input hgp-input-lg" type="search" placeholder="搜索短剧"'
      + '          autocomplete="off" value="' + esc(searchWord) + '">'
      + '        <button type="button" class="hgs-btn primary" id="hgpGo">搜索</button>'
      + '      </div>'
      + '      <div class="hgp-hist-line">'
      + '        <span class="hgp-lab">先前搜索</span>'
      + '        <div class="hgp-hist-inline" id="hgpHist"></div>'
      + '        <button type="button" class="hgp-link" id="hgpClearHist">清除历史</button>'
      + '      </div>'
      + '      <p class="hgp-tip">搜索历史只保存在本机浏览器，不会上传。点结果卡片可查看详情，挑好集数再下载。</p>'
      + '    </div>'
      + '    <div class="hgp-pane"' + (searchMode === 'link' ? '' : ' hidden') + ' id="hgpPaneLink">'
      + '      <div class="hgp-sec-title"><span>🔗 粘贴链接或 ID</span></div>'
      + '      <div class="hgp-big-search">'
      + '        <input id="hgpShare" class="hgp-input hgp-input-lg" type="text"'
      + '          placeholder="粘贴短剧分享链接 或 ID，例如输入短剧 ID" autocomplete="off">'
      + '        <button type="button" class="hgs-btn" id="hgpPaste">粘贴搜索</button>'
      + '        <button type="button" class="hgs-btn primary" id="hgpResolve">一键批量下载</button>'
      + '      </div>'
      + '      <p class="hgp-msg ok" id="hgpShareMsg">识别后会打开剧集详情页勾选集数；进度请到「下载管理」查看。</p>'
      + '    </div>'
      + '  </div>'
      + '  <div id="hgpResult"></div>'
      + '</div>';

    var q = $('hgpQ');
    var modes = $('hgpModes');

    function setMode(mode) {
      searchMode = mode;
      Array.prototype.forEach.call(modes.querySelectorAll('.hgp-tab'), function (t) {
        t.classList.toggle('on', t.dataset.mode === mode);
      });
      $('hgpPaneQ').hidden = mode !== 'q';
      $('hgpPaneLink').hidden = mode !== 'link';
    }
    modes.addEventListener('click', function (e) {
      var t = e.target.closest('.hgp-tab');
      if (t) setMode(t.dataset.mode);
    });

    $('hgpSort').addEventListener('change', function (e) {
      searchSort = e.target.value;
      paintResults();
    });

    function drawHist() {
      var box = $('hgpHist');
      if (!box) return;
      var list = readHist();
      box.innerHTML = '';
      if (!list.length) {
        box.appendChild(el('span', 'hgp-tip', '暂无记录'));
        return;
      }
      list.forEach(function (word) {
        var chip = el('span', 'hgp-chip');
        var btn = el('button', null, word);
        btn.type = 'button';
        btn.addEventListener('click', function () { q.value = word; run(); });
        var x = el('button', 'hgp-chip-x', '×');
        x.type = 'button';
        x.title = '删除这条记录';
        x.addEventListener('click', function (e) {
          e.stopPropagation();
          delHist(word);
          drawHist();
        });
        chip.appendChild(btn);
        chip.appendChild(x);
        box.appendChild(chip);
      });
    }

    function run() {
      var word = (q.value || '').trim();
      if (!word) { q.focus(); return; }
      pushHist(word);
      drawHist();
      doSearch(word);
    }

    $('hgpGo').addEventListener('click', run);
    q.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); run(); }
    });
    $('hgpClearHist').addEventListener('click', function () {
      if (!readHist().length) return;
      if (!confirm('确定清空本机搜索历史？')) return;
      clearHist();
      drawHist();
    });
    drawHist();

    /* 结果卡片 → 整页剧集详情 */
    $('hgpResult').addEventListener('click', function (e) {
      var card = e.target.closest('.hgp-res');
      if (!card) return;
      var sid = card.dataset.sid;
      var item = searchItems.filter(function (x) { return String(x.series_id) === String(sid); })[0];
      if (!item) {
        item = { series_id: sid, title: card.dataset.title, copyright: card.dataset.cp };
      }
      renderDetail($('view'), item, false);
    });

    /* 粘贴链接 */
    $('hgpPaste').addEventListener('click', async function () {
      var msg = $('hgpShareMsg');
      try {
        if (!navigator.clipboard || !navigator.clipboard.readText) {
          msg.textContent = '当前浏览器不支持读取剪贴板，请按 Ctrl+V 手动粘贴';
          return;
        }
        var text = await navigator.clipboard.readText();
        if (!text || !text.trim()) { msg.textContent = '剪贴板里没有文本'; return; }
        $('hgpShare').value = text.trim();
        msg.textContent = '已粘贴，点「粘贴搜索」查看详情，或点「一键批量下载」。';
      } catch (err) {
        msg.textContent = '读取剪贴板失败，请按 Ctrl+V 手动粘贴';
      }
    });

    $('hgpResolve').addEventListener('click', function () {
      var text = ($('hgpShare').value || '').trim();
      if (!text) { $('hgpShareMsg').textContent = '请先粘贴分享文案或链接'; return; }
      resolveShare(text, 'download');
    });
    $('hgpShare').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        var text = ($('hgpShare').value || '').trim();
        if (text) resolveShare(text, 'view');
      }
    });

    if (searchWord) paintResults();
    else q.focus();
  }

  /** 分享文案 / ID → 剧集详情（整页）。mode: view=只看详情，download=识别后直接提交下载。 */
  async function resolveShare(text, mode) {
    var b = bridge();
    var msg = $('hgpShareMsg');
    var btn = $('hgpResolve');
    btn.disabled = true;
    btn.textContent = '识别中…';
    if (msg) msg.textContent = '正在识别分享链接…';
    try {
      var j = await b.api('/share/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': b.apiKey() },
        body: JSON.stringify({ text: text }),
      });
      if (!j || !j.series_id) throw new Error('未返回剧集 ID');
      var item = {
        series_id: j.series_id,
        title: j.title || '短剧',
        copyright: j.copyright || '',
        cover: j.cover || '',
        episode_cnt: j.episode ? (Number(j.episode.index) || 0) : 0,
      };
      renderDetail($('view'), item, mode === 'download');
    } catch (err) {
      if (msg) msg.textContent = '识别失败：' + ((err && err.message) || err);
    } finally {
      btn.disabled = false;
      btn.textContent = '一键批量下载';
    }
  }

  /* ---------- 剧集详情整页（不弹窗） ---------- */

  function renderDetail(view, item, autoDownload) {
    var b = bridge();
    current = 'search';
    SK.setPage('searchDetail');
    detailCtx = {
      item: item, meta: null, episodes: [], sel: {}, auto: !!autoDownload,
    };
    view.innerHTML = ''
      + '<div class="hgp hgp-detail">'
      + '  <div class="hgp-detail-back"><button type="button" class="hgs-btn" id="hgpBack">← 返回搜索</button></div>'
      + '  <div class="hgp-card"><div class="loading">正在读取《' + esc(item.title || '该剧') + '》的剧集…</div></div>'
      + '</div>';
    $('hgpBack').addEventListener('click', function () { renderSearch($('view')); });
    b.api('/episodes?series_id=' + encodeURIComponent(item.series_id)).then(function (j) {
      if (!j || !j.episodes) throw new Error('接口没有返回剧集');
      var d = detailCtx;
      d.meta = j.meta || {};
      d.episodes = j.episodes || [];
      d.episodes.forEach(function (e) { d.sel[String(e.index)] = true; });
      renderDetailBody($('view'));
      if (d.auto) submitDownload();
    }).catch(function (e) {
      view.innerHTML = ''
        + '<div class="hgp hgp-detail">'
        + '  <div class="hgp-detail-back"><button type="button" class="hgs-btn" id="hgpBack">← 返回搜索</button></div>'
        + '  <div class="hgp-card">' + emptyHtml('⚠️', '剧集读取失败', (e && e.message) || String(e)) + '</div>'
        + '</div>';
      $('hgpBack').addEventListener('click', function () { renderSearch($('view')); });
    });
  }

  function renderDetailBody(view) {
    var b = bridge();
    var d = detailCtx;
    var meta = d.meta || {};
    var eps = d.episodes || [];
    var title = meta.title || d.item.title || '短剧';
    var cover = meta.cover || d.item.cover || '';
    var cat = (meta.category || []).slice(0, 3).join(' · ');
    var total = Number(meta.episode_cnt) || eps.length;
    var intro = String(meta.abstract || '');
    var epsHtml = eps.map(function (e) {
      var i = Number(e.index) || 0;
      var on = !!d.sel[String(i)];
      return ''
        + '<label class="hgp-epcard' + (on ? ' sel' : '') + '" data-i="' + i + '">'
        + '  <input type="checkbox" class="hgp-epcb" value="' + i + '"' + (on ? ' checked' : '') + '>'
        + '  <span class="hgp-epcard-t">第' + i + '集</span>'
        + '  <span class="hgp-epcard-s">' + fmtDur(e.duration) + '</span>'
        + '</label>';
    }).join('');

    view.innerHTML = ''
      + '<div class="hgp hgp-detail">'
      + '  <div class="hgp-detail-back"><button type="button" class="hgs-btn" id="hgpBack">← 返回搜索</button></div>'
      + '  <div class="hgp-card hgp-detail-head">'
      + '    <div class="hgp-detail-cover">' + coverHtml(cover, title) + '</div>'
      + '    <div class="hgp-detail-info">'
      + '      <h2>《' + esc(title) + '》</h2>'
      + '      <div class="hgp-detail-meta">红果 · 共 ' + total + ' 集'
      + (meta.status ? ' · ' + esc(meta.status) : '')
      + (cat ? ' · ' + esc(cat) : '') + '</div>'
      + '      <div class="hgp-intro-t">剧情简介</div>'
      + '      <div class="hgp-intro clamp" id="hgpIntro">' + esc(intro || '上游没有提供简介。') + '</div>'
      + (intro ? '<button type="button" class="hgp-link" id="hgpIntroToggle">展开(收起)</button>' : '')
      + '    </div>'
      + '  </div>'
      + '  <div class="hgp-detail-ops">'
      + '    <button type="button" class="hgs-btn" id="hgpPlay">▶ 立即播放</button>'
      + '    <button type="button" class="hgs-btn" id="hgpGoDl">查看下载管理</button>'
      + '    <select class="hgs-select" id="hgpMode" disabled title="当前服务自动选择可用清晰度">'
      + '      <option>自动（番剧优先）</option></select>'
      + '    <button type="button" class="hgs-btn primary" id="hgpDlGo"></button>'
      + '  </div>'
      + '  <div class="hgp-tabs hgp-detail-tabs" id="hgpDetailTabs">'
      + '    <button type="button" class="hgp-tab on" data-t="eps">剧集下载</button>'
      + '    <button type="button" class="hgp-tab" data-t="danmu">弹幕</button>'
      + '    <button type="button" class="hgp-tab" data-t="comment">评论</button>'
      + '    <button type="button" class="hgp-tab" data-t="review">剧评</button>'
      + '  </div>'
      + '  <div class="hgp-card" id="hgpDetailPane">'
      + '    <div class="hgp-eps-bar">'
      + '      <div class="hgp-eps-quick">'
      + '        <button type="button" data-a="all">全选</button>'
      + '        <button type="button" data-a="none">全不选</button>'
      + '        <button type="button" data-a="inv">反选</button>'
      + '        <button type="button" data-a="first10">前10集</button>'
      + '        <button type="button" data-a="first30">前30集</button>'
      + '        <button type="button" data-a="last30">后30集</button>'
      + '      </div>'
      + '      <div class="hgp-range">范围快选：如 1,30 或 1,5,10'
      + '        <input type="text" id="hgpRange" placeholder="1,30">'
      + '        <button type="button" class="hgs-btn" id="hgpRangeGo">应用</button>'
      + '      </div>'
      + '    </div>'
      + '    <div class="hgp-ep-grid" id="hgpEpGrid">' + epsHtml + '</div>'
      + '  </div>'
      + '</div>';

    function updateDlBtn() {
      var btn = $('hgpDlGo');
      if (!btn) return;
      var n = selectedIndexes().length;
      btn.textContent = '⬇ 下载选中剧集 (' + n + '/' + eps.length + ')';
      btn.disabled = n === 0;
    }

    function paintEps() {
      Array.prototype.forEach.call(document.querySelectorAll('#hgpEpGrid .hgp-epcard'), function (card) {
        var i = card.dataset.i;
        var on = !!d.sel[i];
        card.classList.toggle('sel', on);
        var cb = card.querySelector('.hgp-epcb');
        if (cb) cb.checked = on;
      });
      updateDlBtn();
    }

    function applyQuick(act) {
      var indexes = eps.map(function (e) { return Number(e.index) || 0; });
      var last = indexes[indexes.length - 1] || eps.length;
      indexes.forEach(function (i) { d.sel[String(i)] = false; });
      indexes.forEach(function (i) {
        var on = false;
        if (act === 'all') on = true;
        else if (act === 'inv') on = false;   // 上一步已清空，下面单独处理
        else if (act === 'first10') on = i <= 10;
        else if (act === 'first30') on = i <= 30;
        else if (act === 'last30') on = i > last - 30;
        d.sel[String(i)] = on;
      });
      if (act === 'inv') {
        // 反选要基于点击前的状态：这里用 DOM 上的 checkbox 作为快照
        Array.prototype.forEach.call(document.querySelectorAll('#hgpEpGrid .hgp-epcb'), function (cb) {
          d.sel[String(cb.value)] = !cb.checked;
        });
      }
      paintEps();
    }

    $('hgpBack').addEventListener('click', function () { renderSearch($('view')); });

    var tog = $('hgpIntroToggle');
    if (tog) tog.addEventListener('click', function () {
      $('hgpIntro').classList.toggle('clamp');
    });

    $('hgpPlay').addEventListener('click', async function () {
      var pClose = $('pClose');
      var player = $('player');
      if (player && !player.hidden && pClose) pClose.click();
      try {
        await b.openSeries(d.item.series_id, title, { copyright: d.item.copyright || meta.copyright || '' });
      } catch (e) {
        b.toast('打开播放失败：' + ((e && e.message) || e));
      }
    });

    $('hgpGoDl').addEventListener('click', function () {
      if (!window.__hgPages) return;
      var dlBtn = document.querySelector('.hgs-side .hgs-item[data-page="dl"][data-sub="tasks"]');
      window.__hgPages.open('dl', 'tasks', dlBtn || undefined);
    });

    $('hgpDlGo').addEventListener('click', submitDownload);

    $('hgpDetailTabs').addEventListener('click', function (e) {
      var t = e.target.closest('.hgp-tab');
      if (!t) return;
      Array.prototype.forEach.call(this.querySelectorAll('.hgp-tab'), function (x) {
        x.classList.toggle('on', x === t);
      });
      var pane = $('hgpDetailPane');
      if (t.dataset.t === 'eps') {
        pane.hidden = false;
      } else {
        pane.hidden = true;
        var old = $('hgpNoData');
        if (old) old.remove();
        var note = el('div', 'hgp-card hgp-none', '上游接口不提供'
          + (t.dataset.t === 'danmu' ? '弹幕' : t.dataset.t === 'comment' ? '评论' : '剧评')
          + '数据，这一页暂无内容。');
        pane.parentNode.insertBefore(note, pane.nextSibling);
      }
    });

    $('hgpEpGrid').addEventListener('change', function (e) {
      var cb = e.target.closest('.hgp-epcb');
      if (!cb) return;
      d.sel[String(cb.value)] = cb.checked;
      cb.closest('.hgp-epcard').classList.toggle('sel', cb.checked);
      updateDlBtn();
    });

    Array.prototype.forEach.call(document.querySelectorAll('.hgp-eps-quick button'), function (btn) {
      btn.addEventListener('click', function () { applyQuick(btn.dataset.a); });
    });

    $('hgpRangeGo').addEventListener('click', function () {
      var raw = ($('hgpRange').value || '').trim();
      if (!raw) { b.toast('请输入集号，例如 1,30 或 1,5,10'); return; }
      var valid = {};
      eps.forEach(function (e) { valid[Number(e.index)] = true; });
      var picked = {};
      var max = eps.length ? (Number(eps[eps.length - 1].index) || eps.length) : 0;
      var bad = 0;
      raw.split(/[,，\s]+/).filter(Boolean).forEach(function (part) {
        var m = /^(\d+)\s*[-~]\s*(\d*)$/.exec(part);
        if (m) {
          var a = Number(m[1]);
          var z = m[2] ? Number(m[2]) : max;
          if (z < a) { bad++; return; }
          for (var i = a; i <= z; i++) if (valid[i]) picked[i] = true;
          return;
        }
        var n = Number(part);
        if (Number.isInteger(n) && valid[n]) picked[n] = true;
        else bad++;
      });
      eps.forEach(function (e) { d.sel[String(e.index)] = !!picked[Number(e.index)]; });
      paintEps();
      if (bad) b.toast('有 ' + bad + ' 段集号无法识别，已忽略');
    });

    updateDlBtn();
  }

  function selectedIndexes() {
    var d = detailCtx;
    if (!d) return [];
    return (d.episodes || []).map(function (e) { return Number(e.index) || 0; })
      .filter(function (i) { return !!d.sel[String(i)]; })
      .sort(function (a, b) { return a - b; });
  }

  var CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  function cnNum(s) {
    s = String(s || '');
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    var n = 0, d = 0;
    for (var i = 0; i < s.length; i++) {
      if (s[i] === '十') { n += (d || 1) * 10; d = 0; }
      else if (s[i] === '百') { n += (d || 1) * 100; d = 0; }
      else d = CN_NUM[s[i]] !== undefined ? CN_NUM[s[i]] : 0;
    }
    return n + d;
  }
  /** 从剧名里识别季号：第N季 / 第N部 / (N) / season N，识别不到返回 1。 */
  function detectSeason(title) {
    var t = String(title || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    var m = /(?:第)?([一二三四五六七八九十百零两\d]+)[季部]|[（(](?:第)?([一二三四五六七八九十百零两\d]+)[）)]|season(\d+)$/.exec(t);
    if (!m) return 1;
    var v = cnNum(m[1] || m[2] || m[3]);
    return v >= 1 && v <= 99 ? v : 1;
  }

  /** 剧名输入框默认只放纯剧名：剥掉结尾的第N季/第N部/(N)/season N 与尾部标点。 */
  function stripSeasonSuffix(title) {
    // 不用 NFKC：它会把中文全角冒号变成半角，而剧名中间的冒号要原样保留
    var raw = String(title === null || title === undefined ? '' : title).trim();
    var clean = raw.replace(/(?:[（(]\s*)?(?:第\s*[一二三四五六七八九十百零两\d０-９]+\s*[季部]|season\s*[\d０-９]+)(?:\s*[）)])?\s*$/i, '');
    clean = clean.replace(/[：:，,。.、；;！!？?\-—_~　\s]+$/, '').trim();
    return clean || raw;
  }

  /** 下载前确认剧名/季号/集数偏移：决定落盘目录与分集编号。 */
  function submitDownload() {
    var b = bridge();
    var d = detailCtx;
    if (!d || !d.item) return;
    var idxs = selectedIndexes();
    if (!idxs.length) { b.toast('请先勾选至少一集'); return; }
    var proposed = (d.meta && d.meta.title) || d.item.title || '';
    showDownloadConfirm(proposed, idxs.length, function (name, season, offset) {
      doSubmitDownload(name, season, offset);
    });
  }

  function showDownloadConfirm(proposed, count, onOk, onCancel) {
    var old = $('hgpNameModal');
    if (old) old.remove();
    var wrap = el('div', 'hgm-wrap');
    wrap.id = 'hgpNameModal';
    var card = el('div', 'hgm-card');

    var h = el('h3', 'hgm-title', '⬇ 确认下载信息');
    card.appendChild(h);

    var p = el('p', 'hgm-p');
    p.textContent = '共 ' + count + ' 集。以下三项决定文件怎么落盘，确认后再开始下载。';
    card.appendChild(p);

    // 剧名只填不含季号的纯剧名；季号单独填，避免同一部剧不同季落进不同目录
    var labName = el('label', 'hgp-name-label', '1. 剧集名称（不含季号）');
    var input = el('input', 'hgp-name-input');
    input.type = 'text';
    input.value = stripSeasonSuffix(proposed);
    input.maxLength = 60;
    labName.appendChild(input);
    card.appendChild(labName);

    var labSeason = el('label', 'hgp-name-label', '2. 剧集季号');
    var season = el('input', 'hgp-name-input');
    season.type = 'number';
    season.min = '1';
    season.max = '99';
    season.step = '1';
    season.value = String(detectSeason(proposed));
    labSeason.appendChild(season);
    card.appendChild(labSeason);

    var labOffset = el('label', 'hgp-name-label', '3. 剧集集数偏移');
    var offset = el('input', 'hgp-name-input');
    offset.type = 'number';
    offset.min = '-999';
    offset.max = '999';
    offset.step = '1';
    offset.value = '0';
    labOffset.appendChild(offset);
    card.appendChild(labOffset);

    var tip = el('div', 'hgp-name-tip',
      '剧名里不要写季号，季号填在第 2 项。例：名称「游戏入侵：全职高手」+ 季号 2 → '
      + '游戏入侵：全职高手/游戏入侵：全职高手 第02季/。'
      + '偏移填 12 表示把第 1 集存成 S02E13，用于接着上一季/上一段继续编号。');
    card.appendChild(tip);

    var ops = el('div', 'hgm-ops');
    var cancel = el('button', 'hgp-btn', '取消');
    cancel.type = 'button';
    var ok = el('button', 'hgp-btn primary', '确认下载');
    ok.type = 'button';
    cancel.addEventListener('click', function () { wrap.remove(); if (onCancel) onCancel(); });
    ok.addEventListener('click', function () {
      var v = String(input.value || '').trim();
      if (!v) { bridge().toast('剧集名称不能为空'); return; }
      var sv = Number(season.value);
      if (!Number.isInteger(sv) || sv < 1 || sv > 99) { bridge().toast('季号请填 1–99 的整数'); return; }
      var ov = Number(offset.value);
      if (!Number.isInteger(ov)) { bridge().toast('集数偏移请填整数'); return; }
      wrap.remove();
      onOk(v, sv, ov);
    });
    ops.appendChild(cancel);
    ops.appendChild(ok);
    card.appendChild(ops);

    wrap.appendChild(card);
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap) { wrap.remove(); if (onCancel) onCancel(); }
    });
    document.body.appendChild(wrap);
    input.focus();
    input.select();
  }

  /**
   * 给播放器（app.js）复用的 Promise 版确认窗：resolve({title,season,offset}) 或
   * resolve(null)（用户取消）。播放器自带「下载」入口，必须同样走这一步。
   */
  function askDownloadConfirm(proposed, count) {
    return new Promise(function (resolve) {
      showDownloadConfirm(proposed, count || 1,
        function (name, season, offset) { resolve({ title: name, season: season, offset: offset }); },
        function () { resolve(null); });
    });
  }

  /** /download/task 只接受连续区间：把选中的集号切成若干段，逐段启动任务。 */
  async function doSubmitDownload(nameOverride, seasonOverride, offset) {
    var b = bridge();
    var d = detailCtx;
    if (!d || !d.item) return;
    var idxs = selectedIndexes();
    if (!idxs.length) { b.toast('请先勾选至少一集'); return; }
    var ranges = [];
    var lo = idxs[0], hi = idxs[0];
    for (var i = 1; i < idxs.length; i++) {
      if (idxs[i] === hi + 1) hi = idxs[i];
      else { ranges.push([lo, hi]); lo = hi = idxs[i]; }
    }
    ranges.push([lo, hi]);
    var btn = $('hgpDlGo');
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    var ok = 0;
    var errs = [];
    for (var r = 0; r < ranges.length; r++) {
      try {
        await callJson('/download/task', {
          series_id: d.item.series_id, start: ranges[r][0], end: ranges[r][1],
          title: nameOverride || '',
          season: seasonOverride || 1,
          offset: offset || 0,
        });
        ok++;
      } catch (e) {
        errs.push(ranges[r][0] + '-' + ranges[r][1] + '：' + ((e && e.message) || e));
      }
    }
    if (btn && btn.isConnected) {
      btn.disabled = ok === 0;
      btn.textContent = '⬇ 下载选中剧集 (' + idxs.length + '/' + d.episodes.length + ')';
    }
    if (ok) b.toast('已启动 ' + ok + ' 个下载任务，可到「下载管理」查看进度', 4000);
    if (errs.length) b.toast('部分任务失败：' + errs[0], 5000);
  }

  /* ================= 观看记录 / 收藏（共用列表） ================= */

  function isDone(rec) {
    var total = Number(rec.total) || 0;
    var ep = Number(rec.ep) || 0;
    return total > 0 && ep >= total;
  }

  /** 一行记录。kind: history | fav */
  function rowHtml(rec, kind) {
    var total = Number(rec.total) || 0;
    var ep = Number(rec.ep) || 0;
    var prog = total > 0 ? ('看到第 ' + ep + ' 集 / 共 ' + total + ' 集') : ('看到第 ' + ep + ' 集');
    var done = isDone(rec);
    return ''
      + '<div class="hgp-row" data-sid="' + esc(rec.sid) + '">'
      + '  <div class="hgp-row-cover">' + coverHtml(rec.cover, rec.title) + '</div>'
      + '  <div class="hgp-row-main">'
      + '    <div class="hgp-row-title"><span class="hgp-dot">▶</span>' + esc(rec.title || '未命名')
      + (done ? '<span class="hgp-tag">已看完</span>' : '') + '</div>'
      + '    <div class="hgp-row-meta">' + esc(prog) + '</div>'
      + '    <div class="hgp-row-meta">最近观看 ' + esc(fmtTime(rec.at)) + '</div>'
      + '  </div>'
      + '  <div class="hgp-row-ops">'
      + '    <button type="button" class="hgs-btn primary hgp-play" data-sid="' + esc(rec.sid) + '">▶ 继续观看</button>'
      + (kind === 'history'
        ? '    <button type="button" class="hgs-btn hgp-block" data-sid="' + esc(rec.sid) + '">拉黑</button>'
        : '    <button type="button" class="hgs-btn hgp-unfav" data-sid="' + esc(rec.sid) + '">取消收藏</button>')
      + '    <button type="button" class="hgs-btn hgp-del" data-sid="' + esc(rec.sid) + '">移除</button>'
      + '  </div>'
      + '</div>';
  }

  function emptyHtml(icon, title, sub) {
    return '<div class="hgp-empty"><div class="hgp-empty-ic">' + icon + '</div>'
      + '<div class="hgp-empty-t">' + esc(title) + '</div>'
      + '<div class="hgp-empty-s">' + esc(sub) + '</div></div>';
  }

  /* ---- 观看记录 ---- */

  var histFilter = 'all';

  function renderHistory(view) {
    SK.setPage('history');
    var b = bridge();
    var all = b.LIB.read('history');
    var undone = all.filter(function (r) { return !isDone(r); });
    var done = all.filter(isDone);

    var ops = SK.ops();
    if (ops) {
      ops.innerHTML = '';
      var sel = el('select', 'hgs-select');
      [['all', '全部记录'], ['undone', '未看完'], ['done', '已看完']].forEach(function (p) {
        var o = el('option', null, p[1]);
        o.value = p[0];
        sel.appendChild(o);
      });
      sel.value = histFilter;
      sel.addEventListener('change', function () {
        histFilter = sel.value;
        renderHistory($('view'));
      });
      ops.appendChild(sel);

      var clear = el('button', 'hgs-btn', '清空记录');
      clear.type = 'button';
      clear.addEventListener('click', function () {
        if (!confirm('确定清空全部观看记录？此操作不可撤销。')) return;
        b.LIB.clear('history');
        renderHistory($('view'));
      });
      ops.appendChild(clear);
    }

    var list = histFilter === 'undone' ? undone : (histFilter === 'done' ? done : all);

    view.innerHTML = ''
      + '<div class="hgp">'
      + '  <div class="hgp-note">想找上次看到哪一集？同一剧集的多个记录会合并成一条，已看过的剧会在这里标出进度。'
      + '    按剧集名或时间找都很方便；点「继续观看」会从上次那一集接着播。</div>'
      + '  <div class="hgp-stats">'
      + '    <button type="button" class="hgp-stat' + (histFilter === 'all' ? ' on' : '') + '" data-f="all">全部 ' + all.length + '</button>'
      + '    <button type="button" class="hgp-stat' + (histFilter === 'undone' ? ' on' : '') + '" data-f="undone">未看完 ' + undone.length + '</button>'
      + '    <button type="button" class="hgp-stat' + (histFilter === 'done' ? ' on' : '') + '" data-f="done">已看完 ' + done.length + '</button>'
      + '  </div>'
      + '  <div class="hgp-card hgp-list">'
      + (list.length ? list.map(function (r) { return rowHtml(r, 'history'); }).join('')
        : emptyHtml('🕘', '还没有观看记录', '去「发现短剧」挑一部，看过的剧会自动出现在这里。'))
      + '  </div>'
      + '</div>';

    bindRowOps(view, 'history');
    view.querySelectorAll('.hgp-stat').forEach(function (s) {
      s.addEventListener('click', function () {
        histFilter = s.dataset.f;
        renderHistory(view);
      });
    });
  }

  /** 拉黑名单：拉黑后不再出现在观看记录里（只影响本机显示）。 */
  var BLOCK_KEY = 'hg_block';

  function readBlock() {
    try {
      var arr = JSON.parse(localStorage.getItem(BLOCK_KEY) || '[]');
      return Array.isArray(arr) ? arr.map(String) : [];
    } catch (e) { return []; }
  }

  function addBlock(sid) {
    var list = readBlock();
    if (list.indexOf(String(sid)) < 0) list.push(String(sid));
    try { localStorage.setItem(BLOCK_KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
  }

  function bindRowOps(view, kind) {
    var b = bridge();
    view.addEventListener('click', function (e) {
      var play = e.target.closest('.hgp-play');
      if (play) {
        var sid = play.dataset.sid;
        var src = b.LIB.read(kind === 'fav' ? 'fav' : 'history');
        var rec = src.find(function (x) { return String(x.sid) === String(sid); });
        // 不传 startAt：让 app.js 的 resolveStart 按历史记录续播（它会处理集号不从 1 开始的情况）
        b.openSeries(sid, rec ? rec.title : '', { copyright: rec ? rec.copyright : '' });
        return;
      }
      var del = e.target.closest('.hgp-del');
      if (del) {
        var sid2 = del.dataset.sid;
        if (kind === 'fav') b.LIB.removeFav(String(sid2));
        else b.LIB.write('history', b.LIB.read('history').filter(function (x) { return String(x.sid) !== String(sid2); }));
        if (kind === 'fav') renderFav(view); else renderHistory(view);
        return;
      }
      var unfav = e.target.closest('.hgp-unfav');
      if (unfav) {
        b.LIB.removeFav(String(unfav.dataset.sid));
        renderFav(view);
        return;
      }
      var blk = e.target.closest('.hgp-block');
      if (blk) {
        var sid3 = blk.dataset.sid;
        if (!confirm('拉黑后这部短剧会从观看记录中移除，且不再出现在列表里。确定？')) return;
        addBlock(sid3);
        b.LIB.write('history', b.LIB.read('history').filter(function (x) { return String(x.sid) !== String(sid3); }));
        renderHistory(view);
      }
    });
  }

  /* ================= 摇一摇（签筒随机发现） ================= */

  /* 抽取范围：all = 漫剧热播榜 + AI 热播榜合并去重；另外两项单选。 */
  var shakeSources = [
    { id: 'all', name: '全部来源' },
    { id: 'comic', name: '漫剧热播榜' },
    { id: 'ai', name: 'AI热播榜' },
  ];
  var shakeScope = 'all';
  var shakePool = [];        // 剔除已下载后的候选
  var shakePicked = null;    // 当前抽中的条目
  var shakeLastSid = '';     // 上一次抽中的 series_id，避免连续重复
  var shakeLoading = false;

  /* 剧名规范化：下载目录名经 Client.sanitize 处理过（去非法字符/空白），
   * 这里做同样的宽松比对，命中即视为已下载，避免重复抽到同一部。 */
  function normTitle(v) {
    return String(v === null || v === undefined ? '' : v)
      .normalize('NFKC').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
  }

  /** 读取已下载剧名集合：/download/files 的 series[].series 是剧名目录。 */
  async function downloadedNames() {
    var b = bridge();
    var set = {};
    try {
      var j = await b.api('/download/files');
      var rows = (j && j.series) || [];
      rows.forEach(function (r) {
        var n = normTitle(r.series || r.name || r.display);
        if (n) set[n] = 1;
      });
    } catch (e) { /* 读不到就当没有已下载，不阻断抽取 */ }
    return set;
  }

  /** 拉取候选：漫剧热播榜走 /rank?board=hot，AI 热播榜走 /browse?genre=ai_series。 */
  async function loadShakePool() {
    var b = bridge();
    var jobs = [];
    if (shakeScope === 'all' || shakeScope === 'comic') {
      jobs.push(b.api('/rank?board=hot&limit=100').then(function (j) {
        return { src: '漫剧热播榜', items: (j && j.items) || [] };
      }).catch(function () { return { src: '漫剧热播榜', items: [] }; }));
    }
    if (shakeScope === 'all' || shakeScope === 'ai') {
      jobs.push(b.api('/browse?genre=ai_series&sort=hot_score&limit=100').then(function (j) {
        return { src: 'AI热播榜', items: (j && j.items) || [] };
      }).catch(function () { return { src: 'AI热播榜', items: [] }; }));
    }
    var groups = await Promise.all(jobs);
    var done = await downloadedNames();

    var seen = {};
    var pool = [];
    groups.forEach(function (g) {
      (g.items || []).forEach(function (it) {
        var sid = String(it.series_id || '');
        var title = String(it.title || '');
        var n = normTitle(title);
        if (sid === '' || n === '') return;
        if (done[n]) return;                 // 已下载，剔除
        if (seen[sid]) return;               // 两榜重复，去重
        seen[sid] = 1;
        pool.push({
          series_id: sid,
          title: title,
          cover: it.cover || '',
          source: g.src,
          episodes: Number(it.episode_cnt) || 0,
          abstract: String(it.abstract || '').slice(0, 80),
        });
      });
    });
    return pool;
  }

  function shufflePick(pool, avoidSid) {
    if (!pool.length) return null;
    var candidates = pool;
    // 候选多于 1 部时，先排除上一次抽中的
    if (pool.length > 1 && avoidSid) {
      var rest = pool.filter(function (x) { return String(x.series_id) !== String(avoidSid); });
      if (rest.length) candidates = rest;
    }
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  function shakeIntroHtml() {
    return ''
      + '<div class="hgp-shake-head">'
      + '  <span class="hgp-shake-tip">不想挑？把下一部交给短剧签筒。</span>'
      + '  <label class="hgp-shake-scope">抽取范围 '
      + '    <select id="hgpShakeScope">'
      + shakeSources.map(function (s) {
        return '<option value="' + s.id + '"' + (s.id === shakeScope ? ' selected' : '') + '>' + s.name + '</option>';
      }).join('')
      + '    </select>'
      + '  </label>'
      + '</div>'
      + '<div class="hgp-shake-stage" id="hgpShakeStage">'
      + '  <div class="hgp-shake-cup">'
      + '    <button type="button" class="hgp-shake-arrow" id="hgpShakePrev" aria-label="上一部">‹</button>'
      + '    <button type="button" class="hgp-shake-jar" id="hgpShakeJar" aria-label="摇一摇">'
      + '      <svg viewBox="0 0 180 190" class="hgp-shake-svg" aria-hidden="true">'
      + '        <g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '          <path d="M62 78 L50 30" /><path d="M78 78 L70 16" />'
      + '          <path d="M99 78 L104 20" /><path d="M120 78 L134 34" />'
      + '          <path d="M50 74 L130 74 L124 158 Q122 170 108 170 L72 170 Q58 170 56 158 Z" />'
      + '          <path d="M50 74 L130 74" />'
      + '          <path d="M60 150 L120 150" opacity=".55" />'
      + '        </g>'
      + '        <rect x="72" y="98" width="36" height="36" rx="9" fill="currentColor" />'
      + '        <path d="M85 107 L85 125 L101 116 Z" fill="#fff" />'
      + '      </svg>'
      + '    </button>'
      + '    <button type="button" class="hgp-shake-arrow" id="hgpShakeNext" aria-label="下一部">›</button>'
      + '  </div>'
      + '  <div class="hgp-shake-click">点一下，摇出下一部</div>'
      + '  <div class="hgp-shake-copy">'
      + '    <h2>今晚，看点意料之外的</h2>'
      + '    <p>签一部真实短剧，喜欢就开看。</p>'
      + '  </div>'
      + '</div>';
  }

  function shakeResultHtml(item) {
    return ''
      + '<div class="hgp-shake-head">'
      + '  <span class="hgp-shake-tip">不想挑？把下一部交给短剧签筒。</span>'
      + '  <label class="hgp-shake-scope">抽取范围 '
      + '    <select id="hgpShakeScope">'
      + shakeSources.map(function (s) {
        return '<option value="' + s.id + '"' + (s.id === shakeScope ? ' selected' : '') + '>' + s.name + '</option>';
      }).join('')
      + '    </select>'
      + '  </label>'
      + '</div>'
      + '<div class="hgp-shake-result" id="hgpShakeResult">'
      + '  <div class="hgp-shake-result-cover">' + coverHtml(item.cover, item.title) + '</div>'
      + '  <div class="hgp-shake-result-main">'
      + '    <span class="hgp-shake-result-badge">抽中了 · ' + esc(item.source) + '</span>'
      + '    <h2>' + esc(item.title) + '</h2>'
      + '    <p class="hgp-shake-result-meta">红果 · 共 ' + item.episodes + ' 集</p>'
      + (item.abstract ? '<p class="hgp-shake-result-abs">' + esc(item.abstract) + '</p>' : '')
      + '    <div class="hgp-shake-result-ops">'
      + '      <button type="button" class="hgs-btn primary" id="hgpShakePlay">▶ 就这部，开看</button>'
      + '      <button type="button" class="hgs-btn" id="hgpShakeAgain">再摇一次</button>'
      + '    </div>'
      + '  </div>'
      + '</div>'
      + '<div class="hgp-shake-foot">签筒已装好 ' + shakePool.length + ' 部，不会连续抽到同一部</div>';
  }

  function bindShake() {
    var sel = $('hgpShakeScope');
    if (sel) sel.addEventListener('change', function () {
      shakeScope = sel.value;
      shakePicked = null;
      renderShake($('view'));
    });

    var jar = $('hgpShakeJar');
    if (jar) jar.addEventListener('click', function () {
      if (shakeLoading) { bridge().toast('正在装签，稍等一下'); return; }
      shakePicked = shufflePick(shakePool, shakeLastSid);
      if (!shakePicked) { bridge().toast('签筒是空的，换个抽取范围试试'); return; }
      shakeLastSid = String(shakePicked.series_id);
      renderShake($('view'));
    });

    var prev = $('hgpShakePrev');
    if (prev) prev.addEventListener('click', function () { shakeStep(-1); });
    var next = $('hgpShakeNext');
    if (next) next.addEventListener('click', function () { shakeStep(1); });
    var again = $('hgpShakeAgain');
    if (again) again.addEventListener('click', function () {
      shakePicked = shufflePick(shakePool, shakeLastSid);
      if (!shakePicked) { bridge().toast('签筒是空的'); return; }
      shakeLastSid = String(shakePicked.series_id);
      renderShake($('view'));
    });
    var play = $('hgpShakePlay');
    if (play) play.addEventListener('click', async function () {
      if (!shakePicked) return;
      var b = bridge();
      var pClose = $('pClose');
      var player = $('player');
      if (player && !player.hidden && pClose) pClose.click();
      try {
        await b.openSeries(shakePicked.series_id, shakePicked.title, {});
      } catch (e) {
        b.toast('打开播放失败：' + ((e && e.message) || e));
      }
    });
  }

  /** 左右箭头：在候选池里按当前抽中项的位置前后移动一部。 */
  function shakeStep(delta) {
    if (!shakePool.length) return;
    var idx = -1;
    if (shakePicked) {
      for (var i = 0; i < shakePool.length; i++) {
        if (String(shakePool[i].series_id) === String(shakePicked.series_id)) { idx = i; break; }
      }
    }
    var next = idx < 0
      ? (delta > 0 ? 0 : shakePool.length - 1)
      : (idx + delta + shakePool.length) % shakePool.length;
    shakePicked = shakePool[next];
    shakeLastSid = String(shakePicked.series_id);
    renderShake($('view'));
  }

  function renderShake(view) {
    SK.setPage('shake');
    current = 'shake';
    SK.clearOps();

    if (shakePicked) {
      view.innerHTML = '<div class="hgp hgp-shake">' + shakeResultHtml(shakePicked) + '</div>';
      bindShake();
      return;
    }

    view.innerHTML = '<div class="hgp hgp-shake">' + shakeIntroHtml()
      + '<div class="hgp-shake-foot" id="hgpShakeFoot">'
      + (shakeLoading ? '正在装签…' : ('签筒已装好 ' + shakePool.length + ' 部，不会连续抽到同一部'))
      + '</div></div>';
    bindShake();

    if (shakePool.length || shakeLoading) return;
    shakeLoading = true;
    var foot = $('hgpShakeFoot');
    if (foot) foot.textContent = '正在装签：拉取漫剧热播榜与 AI 热播榜…';
    loadShakePool().then(function (pool) {
      shakePool = pool;
      shakeLoading = false;
      if (current !== 'shake') return;
      var f = $('hgpShakeFoot');
      if (f) f.textContent = pool.length
        ? ('签筒已装好 ' + pool.length + ' 部，不会连续抽到同一部')
        : '签筒是空的：榜单里没有可抽的剧，或都已下载';
    }).catch(function (e) {
      shakeLoading = false;
      if (current !== 'shake') return;
      var f = $('hgpShakeFoot');
      if (f) f.textContent = '装签失败：' + ((e && e.message) || String(e));
    });
  }

  /* ---- 收藏与入库 ---- */

  var favTab = 'fav';

  function renderFav(view) {
    SK.setPage('fav');
    var b = bridge();
    var favs = b.LIB.read('fav');
    var ops = SK.ops();
    if (ops) {
      ops.innerHTML = '';
      var cnt = el('span', 'hgs-count');
      cnt.innerHTML = '本机收藏 <b>' + favs.length + '</b> 部';
      ops.appendChild(cnt);
    }

    view.innerHTML = ''
      + '<div class="hgp">'
      + '  <div class="hgp-note">收藏与追更会自动同步到 NAS 的 data 目录（library.json），换设备或清空浏览器数据后可恢复。'
      + '    「今天上新」是上游实时返回的今日新剧，不是日历。</div>'
      + '  <div class="hgp-stats">'
      + '    <button type="button" class="hgp-stat' + (favTab === 'fav' ? ' on' : '') + '" data-t="fav">本机收藏 ' + favs.length + '</button>'
      + '    <button type="button" class="hgp-stat' + (favTab === 'new' ? ' on' : '') + '" data-t="new">今天上新</button>'
      + '  </div>'
      + '  <div class="hgp-card hgp-list" id="hgpFavBox"></div>'
      + '</div>';

    var box = $('hgpFavBox');
    view.querySelectorAll('.hgp-stat').forEach(function (s) {
      s.addEventListener('click', function () {
        favTab = s.dataset.t;
        renderFav(view);
      });
    });

    if (favTab === 'fav') {
      box.innerHTML = favs.length
        ? favs.map(function (r) { return rowHtml(r, 'fav'); }).join('')
        : emptyHtml('⭐', '还没有收藏任何短剧', '在播放器里点「★ 收藏」，或在卡片详情里收藏，剧集会出现在这里。');
      bindRowOps(view, 'fav');
      return;
    }

    box.innerHTML = '<div class="loading">正在获取今天上新的剧…</div>';
    b.api('/latest?genre=short_play&only_today=true&limit=60').then(function (j) {
      var items = j.items || [];
      b.state.items = items;
      if (!items.length) {
        box.innerHTML = emptyHtml('🆕', '今天还没有上新', '上游今天没有返回新剧，过一会儿再来看看。');
        return;
      }
      box.innerHTML = '<div class="hgp-sec-head"><h2>今天上新</h2><span class="muted">' + items.length + ' 部</span></div>'
        + '<div class="grid" id="grid">' + items.map(b.cardTemplate).join('') + '</div>';
      b.bindCards();
      b.setStatus('今天上新 · ' + items.length + ' 部', 'ok');
    }).catch(function (e) {
      box.innerHTML = emptyHtml('⚠️', '获取失败', (e && e.message) || String(e));
    });
  }

  /* ================= 下载管理（整页，截图版） ================= */

  var dlTab = 'tasks';        // tasks | files | merge
  var dlProbe = null;         // ffmpeg 探测结果缓存
  var dlFilterSeries = '';    // 按剧集查看：'' = 全部
  var dlPage = 1;             // 当前页（1 起）
  var dlPageSize = 100;
  var dlChecked = {};         // key = dir + '|' + index（删除已选用）
  var dlRows = [];            // 摊平后的分集行（用于筛选/分页/全选）

  /* 下载管理数据缓存：/download/files 要扫磁盘，每次进页面都等它很慢。
   * 策略 stale-while-revalidate：命中缓存先用旧数据秒渲染，后台静默拉新的存缓存；
   * 轮询与手动刷新走 fresh=true 直接请求；任何写操作后 dlCacheClear() 全清。 */
  var dlCache = {};           // key -> {at, data}
  var DL_TTL = { tasks: 3000, files: 30000, merges: 5000 };
  function dlCached(key) {
    var e = dlCache[key];
    if (!e) return null;
    return (Date.now() - e.at) < (DL_TTL[key] || 10000) ? e.data : null;
  }
  function dlCachePut(key, data) { dlCache[key] = { at: Date.now(), data: data }; return data; }
  function dlCacheClear() { dlCache = {}; }
  /** 读缓存优先；命中则后台刷新缓存（不阻塞当前渲染）。fresh=true 跳过缓存。 */
  async function cachedApi(path, key, fresh) {
    if (!fresh) {
      var hit = dlCached(key);
      if (hit) {
        bridge().api(path).then(function (j) { dlCachePut(key, j); }).catch(function () { /* 后台刷新失败忽略 */ });
        return hit;
      }
    }
    var j = await bridge().api(path);
    dlCachePut(key, j);
    return j;
  }

  var DL_NOTE = '默认顺序下载：同一时刻只跑一个任务、按集号从小到大逐集下载，每集间隔 500ms，可在上方「下载节流」调整。'
    + '临时故障会自动重试。红果片源下载遇到断网、超时或传输不完整时，普通故障最多追加 3 次重试，'
    + '分别等待 10、30、60 秒；注册拒绝或空响应最多追加 6 轮重试，分别等待 15、30、60、120、300、600 秒；'
    + '来源暂不可用则等待 3、8、15 分钟，等待期间可停止或手动重试。但共享冷却期间可手动重试硬启开始。'
    + '权限限制、磁盘错误等需手动处理；重试后仍失败的任务会保留。';
  var DL_NOTE2 = '本软件用于学习研究，建议体验后 24 小时内自行删除；请勿冒用官方或虚假授权名义收费。'
    + '开源协议义务以 GPLv3 为准。上述协议不代表获得平台或版权方授权，也不构成免责承诺。';

  function dlRowKey(r) { return r.dir + '|' + r.index; }

  /** 确保 ffmpeg 探测结果可用：没有或上次失败就拉一次（后端会缓存成功结果）。 */
  async function ensureProbe(force) {
    if (!force && dlProbe && dlProbe.ok) return dlProbe;
    try {
      dlProbe = await bridge().api('/download/merge/probe' + (force ? '?force=1' : ''));
    } catch (e) {
      dlProbe = { ok: false, ffprobe: false, error: String(e) };
    }
    return dlProbe;
  }

  /** 下载节流：读取后端设置、绑定选择；改动即时生效但重启后回到 config.json 默认值。 */
  function bindDlSettings() {
    var msg = $('hgpDlSetMsg');
    var conc = $('hgpDlConc');
    var interval = $('hgpDlInterval');
    if (!conc || !interval) return;
    var b = bridge();
    function paint(s) {
      var mode = s.sequential ? 'seq' : 'par';
      Array.prototype.forEach.call(document.querySelectorAll('input[name="hgpDlMode"]'), function (r) {
        r.checked = r.value === mode;
      });
      conc.value = String(s.concurrency || 1);
      interval.value = String(s.interval_ms || 0);
      conc.disabled = !!s.sequential;
      if (msg) msg.textContent = '同一时刻只跑一个任务 · '
        + (s.sequential ? '顺序下载' : ('并发 ' + s.concurrency + ' 集'));
    }
    function save() {
      var picked = document.querySelector('input[name="hgpDlMode"]:checked');
      var payload = {
        sequential: !picked || picked.value === 'seq',
        concurrency: Number(conc.value) || 1,
        interval_ms: Number(interval.value) || 0,
      };
      callJson('/download/settings', payload).then(function (s) {
        paint(s || payload);
        b.toast('下载节流已更新');
      }).catch(function (e) {
        b.toast('设置失败：' + ((e && e.message) || e));
      });
    }
    b.api('/download/settings').then(paint).catch(function () { /* 老镜像无该接口时静默 */ });
    Array.prototype.forEach.call(document.querySelectorAll('input[name="hgpDlMode"]'), function (r) {
      r.addEventListener('change', save);
    });
    conc.addEventListener('change', save);
    interval.addEventListener('change', save);
  }

  function renderDl(view, tab) {
    SK.setPage('dl');
    if (tab) dlTab = tab;
    var ops = SK.ops();
    if (ops) ops.innerHTML = '';   // 统计改放在页内的条上，页头保持干净

    view.innerHTML = ''
      + '<div class="hgp hgp-dl">'
      + '  <div class="hgp-dl-top">'
      + '    <div class="hgp-dl-stats" id="hgpDlStats"><span class="hgp-stat">加载中…</span></div>'
      + '  </div>'
      + '  <div class="hgp-dl-note">' + esc(DL_NOTE) + '<br>' + esc(DL_NOTE2) + '</div>'
      + '  <div class="hgp-dl-bar">'
      + '    <button type="button" class="hgp-btn primary" id="hgpDlStartAll">▶ 全部开始</button>'
      + '    <button type="button" class="hgp-btn" id="hgpDlPauseAll">⏸ 全部暂停</button>'
      + '    <button type="button" class="hgp-btn" id="hgpDlRetryFail">⚡ 重试失败</button>'
      + '    <button type="button" class="hgp-btn" id="hgpDlMore">更多操作 ▾</button>'
      + '    <span class="hgp-dl-gap"></span>'
      + '    <select class="hgs-select" id="hgpDlSeries"><option value="">选择剧名（全部）</option></select>'
      + '    <button type="button" class="hgp-btn" id="hgpDlMerge">▤ 合并整部剧（多选）</button>'
      + '    <span class="hgp-dl-gap"></span>'
      + '    <button type="button" class="hgp-btn primary" id="hgpDlAdd">⊞ 添加下载</button>'
      + '  </div>'
      + '  <div class="hgp-dl-hint">点「合并整部剧（多选）」勾选多部剧并调整顺序，按队列依次合并，每部各输出一个 mp4。</div>'
      + '  <div class="hgp-dl-settings" id="hgpDlSettings">'
      + '    <span class="hgp-lab">下载节流</span>'
      + '    <label class="hgp-dl-opt"><input type="radio" name="hgpDlMode" value="seq" checked> 顺序下载</label>'
      + '    <label class="hgp-dl-opt"><input type="radio" name="hgpDlMode" value="par"> 并发下载</label>'
      + '    <select class="hgs-select small" id="hgpDlConc" title="并发模式下的同时下载集数">'
      + '      <option value="1">并发 1 集</option><option value="2">并发 2 集</option>'
      + '      <option value="3">并发 3 集</option><option value="4">并发 4 集</option>'
      + '      <option value="6">并发 6 集</option><option value="8">并发 8 集</option>'
      + '    </select>'
      + '    <select class="hgs-select small" id="hgpDlInterval" title="每集之间的最小间隔">'
      + '      <option value="0">间隔 0ms</option><option value="300">间隔 300ms</option>'
      + '      <option value="500">间隔 500ms</option><option value="1000">间隔 1s</option>'
      + '      <option value="3000">间隔 3s</option>'
      + '    </select>'
      + '    <span class="hgp-dl-setmsg" id="hgpDlSetMsg">同一时刻只跑一个任务</span>'
      + '  </div>'
      + '  <div class="hgp-tabs" id="hgpDlTabs">'
      + '    <button type="button" class="hgp-tab' + (dlTab === 'tasks' ? ' on' : '') + '" data-t="tasks">下载任务</button>'
      + '    <button type="button" class="hgp-tab' + (dlTab === 'files' ? ' on' : '') + '" data-t="files">已下载分集</button>'
      + '    <button type="button" class="hgp-tab' + (dlTab === 'merge' ? ' on' : '') + '" data-t="merge">合并任务</button>'
      + '  </div>'
      + '  <div class="hgp-card hgp-dl-card" id="hgpDlBox"><div class="loading">加载中…</div></div>'
      + '</div>';

    $('hgpDlTabs').addEventListener('click', function (e) {
      var t = e.target.closest('.hgp-tab');
      if (!t) return;
      dlTab = t.dataset.t;
      stopTimer();
      dlPage = 1;
      dlChecked = {};
      renderDl($('view'));
    });

    $('hgpDlAdd').addEventListener('click', function () {
      if (window.__hgPages) window.__hgPages.open('search');
    });
    $('hgpDlMerge').addEventListener('click', openMergeDialog);
    $('hgpDlStartAll').addEventListener('click', function () { dlBatchTask('start'); });
    $('hgpDlPauseAll').addEventListener('click', function () { dlBatchTask('pause'); });
    $('hgpDlRetryFail').addEventListener('click', function () { dlBatchTask('retry'); });
    $('hgpDlMore').addEventListener('click', showDlMore);
    bindDlSettings();

    var sel = $('hgpDlSeries');
    if (sel) sel.addEventListener('change', function () {
      dlFilterSeries = sel.value;
      dlPage = 1;
      dlChecked = {};
      if (dlTab === 'files') renderFileRows();
      else if (dlTab === 'tasks') loadTasks();
    });

    ensureProbe(false);   // 进入下载管理即自动探测 ffmpeg，无需手动点「重新检测」
    loadDlStats();
    loadSeriesOptions();
    if (dlTab === 'tasks') loadTasks();
    else if (dlTab === 'files') loadFiles();
    else loadMerges();
  }

  /** 统计条：进行中 / 已完成 / 失败取消，用任务 + 磁盘分集合并计算 */
  async function loadDlStats() {
    var b = bridge();
    var box = $('hgpDlStats');
    if (!box) return;
    try {
      var jt = await cachedApi('/download/tasks', 'tasks', false);
      var tasks = jt.tasks || [];
      var running = 0, bad = 0;
      var doneFiles = 0;
      tasks.forEach(function (t) {
        if (t.status === 'running') running++;
        else if (t.status !== 'done') bad++;
      });
      try {
        var jf = await cachedApi('/download/files', 'files', false);
        doneFiles = (jf.series || []).reduce(function (n, s) { return n + (s.count || 0); }, 0);
      } catch (e) { /* 磁盘统计失败不影响任务统计 */ }
      box.innerHTML = ''
        + '<span class="hgp-stat on">进行中 ' + running + '</span>'
        + '<span class="hgp-stat ok">已完成 ' + doneFiles + '</span>'
        + '<span class="hgp-stat bad">失败/取消 ' + bad + '</span>';
    } catch (e) {
      box.innerHTML = '<span class="hgp-stat">统计获取失败：' + esc((e && e.message) || e) + '</span>';
    }
  }

  /** 剧名下拉：逐季列出（如「持枪入宅：第四季」），value 用季目录相对路径 */
  async function loadSeriesOptions() {
    var b = bridge();
    var sel = $('hgpDlSeries');
    if (!sel) return;
    try {
      var jf = await cachedApi('/download/files', 'files', false);
      var opts = (jf.series || []).slice().sort(function (a, c) {
        return String(a.display || a.name).localeCompare(String(c.display || c.name), 'zh');
      });
      var keep = dlFilterSeries;
      sel.innerHTML = '<option value="">选择剧名（全部）</option>'
        + opts.map(function (s) {
          var label = s.display || s.name;
          return '<option value="' + esc(s.name) + '"' + (s.name === keep ? ' selected' : '') + '>'
            + esc(label) + '</option>';
        }).join('');
      sel.value = keep;
    } catch (e) { /* 静默 */ }
  }

  /* ---------- 批量任务操作 ---------- */

  async function dlBatchTask(act) {
    var b = bridge();
    try {
      var j = await b.api('/download/tasks');
      var tasks = (j.tasks || []).filter(function (t) {
        if (dlFilterSeries && t.title !== dlFilterSeries && t.dir !== dlFilterSeries) return false;
        if (act === 'start') return t.status === 'failed' || t.status === 'cancelled';
        if (act === 'pause') return t.status === 'running' || t.status === 'queued';
        if (act === 'retry') return t.status === 'failed' || t.status === 'cancelled';
        return false;
      });
      if (!tasks.length) { b.toast('没有可操作的任务'); return; }
      if (act !== 'retry' && !confirm('确定对 ' + tasks.length + ' 个任务执行「'
        + (act === 'start' ? '全部开始' : '全部暂停') + '」？')) return;
      var n = 0;
      for (var i = 0; i < tasks.length; i++) {
        try {
          if (act === 'pause') await callJson('/download/task/cancel', { id: tasks[i].id });
          else await callJson('/download/task/retry', { id: tasks[i].id });
          n++;
        } catch (e) { /* 单个失败不影响其它 */ }
      }
      b.toast('已处理 ' + n + ' 个任务');
      dlCacheClear();
      loadTasks(true);
      loadDlStats();
    } catch (e) {
      b.toast('操作失败：' + ((e && e.message) || e));
    }
  }

  function showDlMore(e) {
    var box = $('hgpDlMoreMenu');
    if (box) { box.remove(); return; }
    var m = el('div', 'hgp-menu', '');
    m.id = 'hgpDlMoreMenu';
    [
      ['刷新列表', function () { dlCacheClear(); renderDl($('view')); }],
      ['仅看失败/取消', function () {
        var j = $('hgpDlBox');
        if (!j) return;
        bridge().api('/download/tasks').then(function (r) {
          var bad = (r.tasks || []).filter(function (t) { return t.status === 'failed' || t.status === 'cancelled'; });
          j.innerHTML = bad.length
            ? '<div class="hgp-list">' + bad.map(taskRowHtml).join('') + '</div>'
            : emptyHtml('✓', '没有失败任务', '所有任务都正常。');
        });
      }],
      ['重新检测 ffmpeg', function () {
        var b = bridge();
        ensureProbe(true).then(function (r) {
          b.toast(r.ok ? ('ffmpeg 可用' + (r.ffprobe ? '（含 ffprobe，高质量合并可用）' : '（无 ffprobe，高质量合并不可用）'))
            : ('ffmpeg 不可用：' + (r.error || '未知原因')));
        });
      }],
    ].forEach(function (pair) {
      var btn = el('button', 'hgp-menu-item', pair[0]);
      btn.type = 'button';
      btn.addEventListener('click', function () { m.remove(); pair[1](); });
      m.appendChild(btn);
    });
    $('hgpDlMore').parentNode.appendChild(m);
    var h = function (ev) {
      if (!m.contains(ev.target) && ev.target.id !== 'hgpDlMore') {
        m.remove();
        document.removeEventListener('click', h, true);
      }
    };
    setTimeout(function () { document.addEventListener('click', h, true); }, 0);
  }

  /* ---------- 下载任务 ---------- */

  async function loadTasks(fresh) {
    var box = $('hgpDlBox');
    if (!box) return;
    try {
      var j = await cachedApi('/download/tasks', 'tasks', fresh === true);
      var tasks = (j.tasks || []).filter(function (t) {
        return !dlFilterSeries || t.title === dlFilterSeries || t.dir === dlFilterSeries;
      });
      if (!tasks.length) {
        box.innerHTML = emptyHtml('⬇️', '还没有下载任务',
          '在剧集详情页点「下载选中剧集」，任务会出现在这里。');
        return;
      }
      box.innerHTML = '<div class="hgp-bar"><span class="hgp-lab">共 ' + tasks.length + ' 项</span></div>'
        + '<div class="hgp-list">' + tasks.map(taskRowHtml).join('') + '</div>';
      box.onclick = async function (e) {
        var btn = e.target.closest('button[data-act]');
        if (!btn) return;
        var act = btn.dataset.act, id = btn.dataset.id;
        if (act === 'remove' && !confirm('只移除任务记录，磁盘上已下载的成品会保留。确定？')) return;
        btn.disabled = true;
        try {
          if (act === 'cancel') await callJson('/download/task/cancel', { id: id });
          else if (act === 'retry') await callJson('/download/task/retry', { id: id });
          else if (act === 'remove') await callJson('/download/task/remove', { id: id });
          dlCacheClear();
          loadTasks(true);
          loadDlStats();
        } catch (err) {
          bridge().toast('操作失败：' + ((err && err.message) || err));
          btn.disabled = false;
        }
      };
      if (tasks.some(function (t) { return t.status === 'running' || t.status === 'queued'; })) {
        stopTimer();
        timer = setInterval(function () {
          if (current !== 'dl' || dlTab !== 'tasks') { stopTimer(); return; }
          loadTasks(true);          // 轮询走实时，不吃缓存
          loadDlStats();
        }, 3000);
      }
    } catch (e) {
      box.innerHTML = emptyHtml('⚠️', '任务列表获取失败', (e && e.message) || String(e));
    }
  }

  function taskRowHtml(t) {
    var st = t.status || '';
    var label = st === 'running' ? '下载中' : (st === 'queued' ? '排队中'
      : (st === 'done' ? '已完成' : (st === 'cancelled' ? '已取消' : '失败')));
    var cls = st === 'running' ? 'run' : (st === 'queued' ? 'run'
      : (st === 'done' ? 'ok' : 'bad'));
    var total = Number(t.total) || 0, done = Number(t.done) || 0;
    var pct = total > 0 ? Math.round(done / total * 100) : 0;
    return ''
      + '<div class="hgp-row">'
      + '  <div class="hgp-row-main">'
      + '    <div class="hgp-row-title">' + esc(t.title || t.series_id || '未知剧集') + '</div>'
      + '    <div class="hgp-row-meta">已下载 ' + done + ' / ' + total + ' 集'
      + (t.failed && t.failed.length ? ' · 失败 ' + t.failed.length + ' 集' : '') + '</div>'
      + (t.error ? '    <div class="hgp-row-err">' + esc(t.error) + '</div>' : '')
      + '  </div>'
      + '  <div class="hgp-row-ops">'
      + '    <span class="hgp-badge ' + cls + '">' + label + (st === 'running' ? ' ' + pct + '%' : '') + '</span>'
      + (st === 'running' || st === 'queued' ? '    <button type="button" class="hgs-btn" data-act="cancel" data-id="' + esc(t.id) + '">取消</button>' : '')
      + (st === 'failed' || st === 'cancelled' ? '    <button type="button" class="hgs-btn" data-act="retry" data-id="' + esc(t.id) + '">重试</button>' : '')
      + (st !== 'running' && st !== 'queued' ? '    <button type="button" class="hgs-btn" data-act="remove" data-id="' + esc(t.id) + '">移除</button>' : '')
      + '  </div>'
      + '</div>';
  }

  /* ---------- 已下载分集（摊平 + 分页 + 勾选） ---------- */

  async function loadFiles(fresh) {
    var box = $('hgpDlBox');
    if (!box) return;
    try {
      await ensureProbe(false);   // 失败不缓存，下次进来会重试
      var j = await cachedApi('/download/files', 'files', fresh === true);
      dlRows = [];
      (j.series || []).forEach(function (s) {
        (s.files || []).forEach(function (f) {
          dlRows.push({
            dir: s.name,
            series: s.series || s.name,
            display: s.display || s.name,
            season: s.season || 0,
            index: f.index,
            name: f.name,
            size: f.size,
            cover: f.cover || '',
            has_nfo: !!f.has_nfo,
          });
        });
      });
      dlRows.sort(function (a, b) {
        return a.series.localeCompare(b.series, 'zh') || a.season - b.season || a.index - b.index;
      });
      renderFileRows();
    } catch (e) {
      box.innerHTML = emptyHtml('⚠️', '已下载列表获取失败', (e && e.message) || String(e));
    }
  }

  function renderFileRows() {
    var box = $('hgpDlBox');
    if (!box) return;
    var rows = dlFilterSeries
      ? dlRows.filter(function (r) { return r.dir === dlFilterSeries; })
      : dlRows.slice();
    var total = rows.length;
    var pages = Math.max(1, Math.ceil(total / dlPageSize));
    if (dlPage > pages) dlPage = pages;
    var begin = (dlPage - 1) * dlPageSize;
    var view = rows.slice(begin, begin + dlPageSize);
    var picked = Object.keys(dlChecked).filter(function (k) { return dlChecked[k]; }).length;

    if (!total) {
      box.innerHTML = emptyHtml('💾', '还没有已下载的分集',
        '下载完成的剧集会出现在这里，选中剧名后可以整季合并。');
      return;
    }

    var head = ''
      + '<div class="hgp-bar hgp-dl-toolbar">'
      + '  <span class="hgp-lab">按剧集查看</span>'
      + '  <span class="hgp-dl-cur">' + esc(dlFilterSeries || ('全部剧集 (' + total + ' 项)')) + '</span>'
      + '  <span class="hgp-dl-gap"></span>'
      + '  <button type="button" class="hgp-btn small" id="hgpDlAll">☑ 全选</button>'
      + '  <button type="button" class="hgp-btn small" id="hgpDlDelSel">🗑 删除已选 (' + picked + ' 项)</button>'
      + '  <span class="hgp-dl-cur">共 ' + total + ' 项 · 当前 ' + (begin + 1) + '-'
      + Math.min(begin + dlPageSize, total) + ' 项</span>'
      + '  <span class="hgp-dl-gap"></span>'
      + '  <button type="button" class="hgp-btn small" id="hgpDlPrev"' + (dlPage <= 1 ? ' disabled' : '') + '>上一页</button>'
      + '  <span class="hgp-dl-cur">第 ' + dlPage + ' / ' + pages + ' 页</span>'
      + '  <button type="button" class="hgp-btn small" id="hgpDlNext"' + (dlPage >= pages ? ' disabled' : '') + '>下一页</button>'
      + '</div>';

    var list = view.map(function (r) {
      var key = dlRowKey(r);
      var title = '《' + r.series + '》' + r.name;
      return ''
        + '<div class="hgp-dl-row">'
        + '  <label class="hgp-dl-pick"><input type="checkbox" class="hgp-dl-cb" data-key="' + esc(key) + '"'
        + (dlChecked[key] ? ' checked' : '') + '></label>'
        + '  <span class="hgp-dl-cover">' + coverHtml(r.cover, r.series) + '</span>'
        + '  <span class="hgp-dl-title">' + esc(title) + '</span>'
        + '  <span class="hgp-badge ok">已完成</span>'
        + '  <span class="hgp-dl-gap"></span>'
        + '  <button type="button" class="hgp-ic" data-act="open" data-dir="' + esc(r.dir) + '"'
        + ' title="打开所在目录">📁</button>'
        + '  <button type="button" class="hgp-ic" data-act="del-ep" data-dir="' + esc(r.dir) + '"'
        + ' data-index="' + r.index + '" title="删除这一集">🗑</button>'
        + '</div>';
    }).join('');

    box.innerHTML = head + '<div class="hgp-dl-list">' + list + '</div>';

    var all = $('hgpDlAll');
    if (all) all.addEventListener('click', function () {
      var every = view.every(function (r) { return dlChecked[dlRowKey(r)]; });
      view.forEach(function (r) { dlChecked[dlRowKey(r)] = !every; });
      renderFileRows();
    });
    var delSel = $('hgpDlDelSel');
    if (delSel) delSel.addEventListener('click', function () {
      var keys = Object.keys(dlChecked).filter(function (k) { return dlChecked[k]; });
      if (!keys.length) { bridge().toast('请先勾选要删除的分集'); return; }
      var groups = {};
      keys.forEach(function (k) {
        var i = k.lastIndexOf('|');
        var dir = k.slice(0, i), idx = Number(k.slice(i + 1));
        (groups[dir] = groups[dir] || []).push(idx);
      });
      if (!confirm('确定删除勾选的 ' + keys.length + ' 集？此操作不可撤销。')) return;
      var n = 0;
      (async function () {
        for (var dir in groups) {
          for (var j = 0; j < groups[dir].length; j++) {
            try {
              await callJson('/download/files/delete', { dir: dir, index: groups[dir][j] });
              n++;
            } catch (e) { /* 单集失败继续 */ }
          }
        }
        dlChecked = {};
        bridge().toast('已删除 ' + n + ' 集');
        dlCacheClear();
        loadFiles(true);
      })();
    });
    var prev = $('hgpDlPrev');
    if (prev) prev.addEventListener('click', function () { if (dlPage > 1) { dlPage--; renderFileRows(); } });
    var next = $('hgpDlNext');
    if (next) next.addEventListener('click', function () { if (dlPage < pages) { dlPage++; renderFileRows(); } });

    box.onclick = async function (e) {
      var cb = e.target.closest('.hgp-dl-cb');
      if (cb) { dlChecked[cb.dataset.key] = cb.checked; return; }
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      var dir = btn.dataset.dir;
      if (btn.dataset.act === 'open') {
        bridge().toast('目录：' + dir);
        return;
      }
      if (btn.dataset.act === 'del-ep') {
        var idx = Number(btn.dataset.index);
        if (!confirm('确定删除《' + dir + '》第 ' + idx + ' 集？此操作不可撤销。')) return;
        try {
          await callJson('/download/files/delete', { dir: dir, index: idx });
          delete dlChecked[dir + '|' + idx];
          dlCacheClear();
          loadFiles(true);
        } catch (err) { bridge().toast('删除失败：' + ((err && err.message) || err)); }
      }
    };
  }

  /* ---------- 合并弹窗（截图版） ---------- */

  /** 多选合并入口：拉取全部已下载剧，弹出可勾选、可调顺序的队列。 */
  async function openMergeDialog() {
    await ensureProbe(false);   // 点合并时兜底探测，避免「没先进过已下载页」就报不可用
    if (!dlProbe || !dlProbe.ok) {
      var why = (dlProbe && dlProbe.error) ? ('：' + dlProbe.error) : '';
      bridge().toast('ffmpeg 不可用，无法合并' + why + '（可在下载管理「更多 → 重新检测 ffmpeg」里查看具体原因）');
      return;
    }
    var b = bridge();
    try {
      var jf = await b.api('/download/files');
      var series = (jf.series || []).slice().sort(function (a, c) {
        return String(a.display || a.name).localeCompare(String(c.display || c.name), 'zh');
      });
      if (!series.length) { b.toast('还没有已下载的剧集'); return; }
      showMergeModal(series, !!dlProbe.ffprobe);
    } catch (e) {
      b.toast('读取已下载剧集失败：' + ((e && e.message) || e));
    }
  }

  /**
   * 多选合并弹窗：勾选多部剧，右侧显示队列顺序，可用 ↑↓ 调整。
   * 提交后按队列顺序串行合并，每部各自输出一个 mp4。
   */
  function showMergeModal(series, hasFfprobe) {
    var old = $('hgpMergeModal');
    if (old) old.remove();
    var wrap = el('div', 'hgm-wrap');
    wrap.id = 'hgpMergeModal';
    var card = el('div', 'hgm-card hgm-wide');

    card.appendChild(el('h3', 'hgm-title', '▤ 合并整部剧（多选）'));
    card.appendChild(el('p', 'hgm-p',
      '勾选要合并的剧，按右侧队列顺序依次合并；同一时刻只合并一部，前一部完成后自动开始下一部。'
      + '每部各自输出一个 mp4 到剧根目录，未下载的分集不会自动补全。'));

    var body = el('div', 'hgm-body');

    // 左侧：全部剧集勾选列表
    var left = el('div', 'hgm-pane');
    left.appendChild(el('div', 'hgm-pane-title', '选择剧集（' + series.length + '）'));
    var list = el('div', 'hgm-slist');
    var labelOf = {};
    series.forEach(function (s) {
      var name = s.name;
      labelOf[name] = s.display || s.name;
      var row = el('label', 'hgm-srow');
      var cb = el('input', 'hgm-scb');
      cb.type = 'checkbox';
      cb.value = name;
      row.appendChild(cb);
      row.appendChild(el('span', 'hgm-sname', labelOf[name]));
      row.appendChild(el('span', 'hgm-scount', (s.count || 0) + ' 集'));
      list.appendChild(row);
    });
    left.appendChild(list);
    var quick = el('div', 'hgm-quick');
    var allBtn = el('button', 'hgp-btn small', '全选');
    allBtn.type = 'button';
    var noneBtn = el('button', 'hgp-btn small', '清空');
    noneBtn.type = 'button';
    quick.appendChild(allBtn);
    quick.appendChild(noneBtn);
    left.appendChild(quick);
    body.appendChild(left);

    // 右侧：合并队列（勾选顺序，可 ↑↓ 调整）
    var right = el('div', 'hgm-pane');
    right.appendChild(el('div', 'hgm-pane-title', '合并队列（按此顺序）'));
    var queue = el('div', 'hgm-queue');
    right.appendChild(queue);
    body.appendChild(right);

    card.appendChild(body);
    card.appendChild(el('p', 'hgm-p muted',
      '合并方式都保留原文件，只合并已下载分集，不自动补全，也不会把低清变成高清。'));

    var lab = el('label', 'hgm-check');
    var delCb = el('input', null, '');
    delCb.type = 'checkbox';
    lab.appendChild(delCb);
    lab.appendChild(document.createTextNode('合并成功后删除已合并分集'));
    card.appendChild(lab);
    card.appendChild(el('div', 'hgm-check-tip',
      '开启后会永久删除本次已合并的分集视频；合并失败、取消或输出不存在时不会删除。'));

    var picked = [];   // 按勾选/调整后的顺序保存剧目录名
    function paintQueue() {
      queue.innerHTML = '';
      if (!picked.length) {
        queue.appendChild(el('div', 'hgm-qempty', '尚未勾选剧集'));
        return;
      }
      picked.forEach(function (dir, i) {
        var row = el('div', 'hgm-qrow');
        row.appendChild(el('span', 'hgm-qno', (i + 1) + '.'));
        row.appendChild(el('span', 'hgm-qname', labelOf[dir] || dir));
        var acts = el('span', 'hgm-qacts');
        if (i > 0) {
          var up = el('button', 'hgp-ic', '↑');
          up.type = 'button';
          up.title = '上移';
          up.addEventListener('click', function () {
            var t = picked[i - 1]; picked[i - 1] = picked[i]; picked[i] = t; paintQueue();
          });
          acts.appendChild(up);
        }
        if (i < picked.length - 1) {
          var dn = el('button', 'hgp-ic', '↓');
          dn.type = 'button';
          dn.title = '下移';
          dn.addEventListener('click', function () {
            var t = picked[i + 1]; picked[i + 1] = picked[i]; picked[i] = t; paintQueue();
          });
          acts.appendChild(dn);
        }
        var rm = el('button', 'hgp-ic', '✕');
        rm.type = 'button';
        rm.title = '移出队列';
        rm.addEventListener('click', function () {
          picked.splice(i, 1);
          Array.prototype.forEach.call(list.querySelectorAll('.hgm-scb'), function (cb) {
            if (cb.value === dir) cb.checked = false;
          });
          paintQueue();
        });
        acts.appendChild(rm);
        row.appendChild(acts);
        queue.appendChild(row);
      });
    }
    paintQueue();

    Array.prototype.forEach.call(list.querySelectorAll('.hgm-scb'), function (cb) {
      cb.addEventListener('change', function () {
        var v = cb.value;
        if (cb.checked) { if (picked.indexOf(v) < 0) picked.push(v); }
        else { picked = picked.filter(function (x) { return x !== v; }); }
        paintQueue();
      });
    });
    allBtn.addEventListener('click', function () {
      picked = series.map(function (s) { return s.name; });
      Array.prototype.forEach.call(list.querySelectorAll('.hgm-scb'), function (cb) { cb.checked = true; });
      paintQueue();
    });
    noneBtn.addEventListener('click', function () {
      picked = [];
      Array.prototype.forEach.call(list.querySelectorAll('.hgm-scb'), function (cb) { cb.checked = false; });
      paintQueue();
    });

    var ops = el('div', 'hgm-ops');
    var defs = [
      ['hq', '高质量分辨率合并', !hasFfprobe, '未检测到 ffprobe，无法检查分辨率'],
      ['cancel', '取消', false, ''],
      ['compat', '兼容合并 (H.264)', false, ''],
      ['smart', '智能快速合并', false, ''],
    ];
    defs.forEach(function (d) {
      var btn = el('button', 'hgp-btn' + (d[0] === 'smart' ? ' primary' : ''), d[1]);
      btn.type = 'button';
      if (d[2]) { btn.disabled = true; btn.title = d[3]; }
      btn.addEventListener('click', function () {
        if (d[0] === 'cancel') { wrap.remove(); return; }
        if (!picked.length) { bridge().toast('请至少勾选一部剧'); return; }
        var batch = picked.slice();
        var del = delCb.checked;
        wrap.remove();
        doMergeBatch(batch, d[0], del);
      });
      ops.appendChild(btn);
    });
    card.appendChild(ops);
    wrap.appendChild(card);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) wrap.remove(); });
    document.body.appendChild(wrap);
  }

  async function doMergeBatch(dirs, mode, deleteAfter) {
    var b = bridge();
    try {
      var r = await callJson('/download/merge/batch', {
        dirs: dirs, mode: mode || 'smart', delete_after: deleteAfter === true,
      });
      var n = (r.tasks || []).length;
      var errs = r.errors || [];
      var msg = '已按顺序提交 ' + n + ' 部剧的合并任务（'
        + ({ hq: '高质量', fast: '快速', compat: '兼容', smart: '智能' }[mode] || '智能') + '），将依次进行';
      if (errs.length) msg += '；' + errs.length + ' 部未入队：' + errs[0];
      b.toast(msg);
      dlCacheClear();
      dlTab = 'merge';
      renderDl($('view'));
    } catch (e) {
      b.toast('合并失败：' + ((e && e.message) || e));
    }
  }

  async function loadMerges(fresh) {
    var box = $('hgpDlBox');
    if (!box) return;
    try {
      var j = await cachedApi('/download/merges', 'merges', fresh === true);
      var tasks = j.tasks || [];
      if (!tasks.length) {
        box.innerHTML = emptyHtml('🎬', '还没有合并任务',
          '点「合并整部剧（多选）」勾选剧集并调整顺序，按队列依次合并。');
        return;
      }
      box.innerHTML = '<div class="hgp-list">' + tasks.map(function (t) {
        var st = t.status;
        var label = st === 'running' ? '合并中'
          : (st === 'queued' ? ('排队中' + (t.queue_pos ? ' 第' + t.queue_pos + '位' : ''))
          : (st === 'done' ? '已完成' : '失败'));
        var cls = st === 'running' ? 'run' : (st === 'queued' ? 'wait' : (st === 'done' ? 'ok' : 'bad'));
        var modeName = { hq: '高质量', fast: '快速', compat: '兼容', smart: '智能' }[t.mode] || (t.mode || '智能');
        var pct = Math.max(0, Math.min(100, Number(t.progress) || 0));
        var bar = (st === 'running' || st === 'done')
          ? '    <div class="hgp-prog"><div class="hgp-prog-fill" style="width:' + pct + '%"></div>'
            + '<span class="hgp-prog-txt">' + pct + '%' + (t.phase ? ' · ' + esc(t.phase) : '') + '</span></div>'
          : '';
        return ''
          + '<div class="hgp-row">'
          + '  <div class="hgp-row-main">'
          + '    <div class="hgp-row-title">' + esc(t.out_name || t.dir) + '</div>'
          + '    <div class="hgp-row-meta">' + t.count + ' 集 · ' + esc(modeName) + '合并'
          + (t.attempt && t.attempt !== t.mode ? ' · 实际 ' + esc(t.attempt) : '')
          + (t.no_audio ? ' · 成品无声音（源音频损坏）' : '')
          + (t.deleted_sources ? ' · 已删除 ' + t.deleted_sources + ' 个源文件' : '') + '</div>'
          + bar
          + (t.size ? '    <div class="hgp-row-meta">' + fmtSize(t.size) + '</div>' : '')
          + (t.error ? '    <div class="hgp-row-err">' + esc(t.error) + '</div>' : '')
          + '  </div>'
          + '  <div class="hgp-row-ops"><span class="hgp-badge ' + cls + '">' + label + '</span></div>'
          + '</div>';
      }).join('') + '</div>';

      if (tasks.some(function (t) { return t.status === 'running' || t.status === 'queued'; })) {
        stopTimer();
        timer = setInterval(function () {
          if (current !== 'dl' || dlTab !== 'merge') { stopTimer(); return; }
          loadMerges(true);         // 合并进度需要实时，不吃缓存
        }, 1200);
      }
    } catch (e) {
      box.innerHTML = emptyHtml('⚠️', '合并任务获取失败', (e && e.message) || String(e));
    }
  }

  /* ================= 红果账号 ================= */

  async function renderAccount(view) {
    SK.setPage('account');
    var b = bridge();
    var key = b.apiKey() || '';
    var masked = key.length > 12 ? (key.slice(0, 8) + '••••••••' + key.slice(-4)) : (key || '（未获取）');

    var ops = SK.ops();
    if (ops) {
      ops.innerHTML = '';
      var recheck = el('button', 'hgs-btn', '重新检测服务');
      recheck.type = 'button';
      recheck.addEventListener('click', function () { renderAccount($('view')); });
      ops.appendChild(recheck);
      var keyBtn = el('button', 'hgs-btn', '密钥设置');
      keyBtn.type = 'button';
      keyBtn.addEventListener('click', function () {
        var k = $('keyBtn');
        if (k) k.click();
      });
      ops.appendChild(keyBtn);
    }

    view.innerHTML = ''
      + '<div class="hgp">'
      + '  <div class="hgp-card hgp-acct">'
      + '    <div class="hgp-acct-head">'
      + '      <div class="hgp-acct-ic">👤</div>'
      + '      <div>'
      + '        <div class="hgp-acct-name">本地链路</div>'
      + '        <div class="hgp-row-meta">未登录红果账号 · 本服务只用本地链路密钥访问上游</div>'
      + '      </div>'
      + '    </div>'
      + '    <div class="hgp-kv"><span>API 地址</span><code>' + esc(b.apiBase()) + '</code></div>'
      + '    <div class="hgp-kv"><span>链路密钥</span><code>' + esc(masked) + '</code>'
      + '      <button type="button" class="hgs-btn" id="hgpCopyKey">复制</button></div>'
      + '    <div class="hgp-kv"><span>服务状态</span><span id="hgpHealth">检测中…</span></div>'
      + '    <div class="hgp-kv"><span>本机记录</span><span>观看记录 '
      + b.LIB.read('history').length + ' 条 · 收藏 ' + b.LIB.read('fav').length + ' 条</span></div>'
      + '  </div>'
      + '  <div class="hgp-card hgp-note-card">'
      + '    <h3>关于「红果账号」</h3>'
      + '    <p>上游 hongguo-web <b>没有账号体系</b>：它不登录红果账号，也不提供 APP 观看记录、官方收藏夹、'
      + '    上新日历这些需要登录才能拿到的数据。</p>'
      + '    <p>所以这一页只展示本地链路密钥与服务状态。播放历史与收藏会同步到 NAS 的 '
      + '    <code>data/library.json</code>，换设备或清空浏览器数据后打开本站即可自动恢复。</p>'
      + '    <p>如果你需要账号登录、APP 观看记录同步、官方收藏夹，那要用桌面版客户端 —— '
      + '    它的这部分能力在 Electron 主进程里，浏览器访问不到，NAS 上跑不起来。</p>'
      + '  </div>'
      + '</div>';

    var copy = $('hgpCopyKey');
    if (copy) {
      copy.addEventListener('click', function () {
        if (!key) { b.toast('还没有密钥'); return; }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(key).then(function () { b.toast('密钥已复制'); },
            function () { b.toast('复制失败，请手动选中复制'); });
        } else {
          b.toast('当前浏览器不支持复制，请手动选中');
        }
      });
    }

    try {
      var h = await b.reportHealth();
      var ready = (h.sign_backends || []).filter(function (x) { return x.ready; }).length;
      var total = (h.sign_backends || []).length;
      var box = $('hgpHealth');
      if (box) {
        box.innerHTML = '正常 · 已运行 ' + Math.floor((h.uptime_s || 0) / 60) + ' 分钟 · 签名后端 '
          + ready + '/' + total + ' 就绪 · 上游 ' + esc(h.api_host || '');
      }
    } catch (e) {
      var box2 = $('hgpHealth');
      if (box2) box2.textContent = '连接失败：' + ((e && e.message) || e);
    }
  }

  /* ---------- 对外接口 ---------- */

  window.__hgPages = {
    ready: true,
    open: open,
    current: function () { return current; },
    askDownloadConfirm: askDownloadConfirm,
  };

  libSyncStart();   // 启动即从 NAS 恢复本机记录（异步，不阻塞页面）
})();
