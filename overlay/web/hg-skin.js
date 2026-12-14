/* 侧栏版界面皮肤（发现短剧页 + 左侧导航）
 *
 * 与 app.js 的关系：
 *   app.js 是闭包，内部函数拿不到。这里不重写任何业务逻辑，
 *   只做两件事：
 *     1) 重组 DOM：把顶栏里的品牌与标签搬进左侧导航栏，主区变成「顶栏 + 页头 + 视图」；
 *     2) 渲染「发现短剧」页：数据仍走 app.js 暴露的 __hg 桥（同一个 api / 分页 / 卡片模板），
 *        因此播放、下载、历史、收藏、密钥等行为与上游完全一致。
 *
 * 依赖：patch.js 已把 app.js 的 home 分支改为调用 window.__hgSkin.renderHome()，
 *       并在 app.js 末尾暴露 window.__hg。
 */
(function () {
  'use strict';

  var bridge = null;          // window.__hg
  var headEl = null;          // 页头容器
  var titleEl = null;
  var subEl = null;
  var opsEl = null;
  var countEl = null;
  var built = false;

  /* 侧栏文案：与官方网页版一致的分组 */
  var TAB_LABEL = {
    home: '发现短剧',
    rank: '热播排行',
    latest: '最新上架',
    browse: '筛选浏览',
  };

  /* 侧栏图标：走 data-ic，由 CSS ::before 渲染，不引入图标字体 */
  var TAB_ICON = {
    home: '🎬',
    rank: '🔥',
    latest: '🆕',
    browse: '🧭',
  };

  var PAGE = {
    home: ['发现短剧', '找一部想看的，让故事发生。'],
    rank: ['热播排行', '按热度看当下最火的作品。'],
    latest: ['最新上架', '今天刚上新的短剧都在这里。'],
    browse: ['筛选浏览', '按题材、设定、背景与时间自由组合。'],
    search: ['搜索结果', '按剧名匹配到的全部作品。'],
    // 以下由 hg-pages.js 接管的整页
    searchPage: ['找到下一部好剧', '搜一个剧名，或粘贴分享链接。挑喜欢的集数，保存到本地慢慢看。'],
    searchDetail: ['找到下一部好剧', '挑好要下载的集数，一键保存到本地。'],
    history: ['观看记录', '看过的剧都在这里，随时接着看。'],
    fav: ['收藏与入库', '本机收藏的剧，以及今天刚上新的作品。'],
    dl: ['下载管理', '下载任务、已下载成品与整包合并。'],
    account: ['红果账号', '本地链路密钥与服务状态。'],
    shake: ['摇一摇', '不想挑？把下一部交给短剧签筒。'],
  };

  /* 体裁：上游 /browse 的 genre 取值 ↔ 筛选面板里的显示名 */
  var GENRES = [
    { id: 'short_play', name: '真人剧' },
    { id: 'comic_series', name: '漫剧' },
    { id: 'ai_series', name: 'AI剧' },
  ];

  /* 兜底：/filters 拿不到时用内置值（名称可被后端 FILTER_* 映射表识别） */
  var SORTS = [
    { id: 'hot_score', name: '最高热度' },
    { id: 'online_time', name: '最新上架' },
    { id: 'hot_collect', name: '最高收藏' },
  ];
  var DAYS = [
    { id: 'days_7', name: '7天内上新' },
    { id: 'days_14', name: '14天内上新' },
    { id: 'days_30', name: '30天内上新' },
    { id: 'days_90', name: '90天内上新' },
  ];
  var STATUS = ['', '已完结', '连载中'];

  /* 发现页当前条件。
   * 主题 / 榜单 / 上架时间一律存 /filters 给的 selector_item_id：
   * 实测传中文名（除排序与状态外）上游不认，会返回 0 条。 */
  var S = {
    genre: 'short_play',
    sort: 'hot_score',
    theme: '',           // 单选 id；上游多主题是「与」关系，多选必然 0 条
    status: '',
    days: '',
    condOff: false,
    seq: 0,
  };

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

  /* ---------- 骨架：侧栏 + 主区 + 页头 ---------- */

  function build() {
    if (built) return;
    var topbar = document.querySelector('body > header.topbar');
    var view = $('view');
    var statusbar = document.querySelector('body > footer.statusbar');
    if (!topbar || !view) return;

    var brand = topbar.querySelector('.brand');
    var tabs = $('tabs');

    var app = el('div', 'hgs-app');
    var side = el('aside', 'hgs-side');
    var main = el('div', 'hgs-main');

    /* 侧栏：品牌 → 分组标题 → 导航 → 底部设置 */
    if (brand) {
      // 上游 .brand 是「红果 + 短剧 · 网页版」两个 span；这里换成「图标 + 名称 + 副标题」
      // 图标用内联 SVG（播放三角），不能用 ::before/::after 画——伪元素是兄弟节点，定位会跑偏
      brand.innerHTML = '';
      var ic = el('span', 'hgs-logo-ic');
      ic.setAttribute('aria-hidden', 'true');
      ic.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16">'
        + '<path d="M8 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8A1 1 0 0 0 8 5.2z" fill="#fff"/>'
        + '</svg>';
      var txt = el('span', 'hgs-brand-txt');
      txt.appendChild(el('span', 'logo', '红果短剧'));
      txt.appendChild(el('span', 'sub', '看一眼，就喜欢的作品'));
      brand.appendChild(ic);
      brand.appendChild(txt);
      side.appendChild(brand);
    }
    side.appendChild(el('div', 'hgs-side-label', '内容'));
    if (tabs) {
      // 上游 4 个 .tab 直接搬进来，app.js 的点击委托照常生效
      Array.prototype.forEach.call(tabs.querySelectorAll('.tab'), function (b) {
        var t = b.dataset.tab;
        if (TAB_LABEL[t]) b.textContent = TAB_LABEL[t];
        if (TAB_ICON[t]) b.setAttribute('data-ic', TAB_ICON[t]);
      });
      side.appendChild(tabs);
    }

    side.appendChild(el('div', 'hgs-side-label', '我的'));
    // 侧栏整页：点击后由 hg-pages.js 接管 #view。
    // 数据页（下载管理 / 观看记录 / 收藏 / 账号）都做成了整页，不再弹旧弹层；
    // hg-pages.js 还没加载时（极少见）退回原来的弹层按钮，功能不丢。
    var mine = [
      ['🎲', '摇一摇', 'shake', ''],
      ['🔍', '搜索与下载', 'search', ''],
      ['🕘', '观看记录', 'history', ''],
      ['⭐', '收藏与入库', 'fav', ''],
      ['⬇️', '下载管理', 'dl', 'tasks'],
      ['🔑', '红果账号', 'account', ''],
    ];
    mine.forEach(function (quad) {
      var b = el('button', 'hgs-item', quad[1]);
      b.type = 'button';
      b.setAttribute('data-ic', quad[0]);
      b.setAttribute('data-page', quad[2]);
      b.setAttribute('data-sub', quad[3]);
      b.addEventListener('click', function () {
        if (window.__hgPages && typeof window.__hgPages.open === 'function') {
          // 把被点的按钮一起传过去：下载管理整页只有一个入口，高亮也更稳定
          window.__hgPages.open(quad[2], quad[3], b);
          return;
        }
        // 兜底：皮肤先于 hg-pages.js 加载时的旧行为
        if (quad[2] === 'search') focusSearch();
        else if (quad[2] === 'history') clickIf('histBtn');
        else if (quad[2] === 'fav') clickIf('favBtn');
        else if (quad[2] === 'dl') clickIf('dlMgrBtn') || clickIf('dlBtn');
        else if (quad[2] === 'shake') { /* 摇一摇只有整页实现，hg-pages.js 未加载时静默 */ }
        else clickIf('keyBtn');
      });
      side.appendChild(b);
    });

    var foot = el('div', 'hgs-side-foot');
    var setBtn = el('button', 'hgs-item', '设置');
    setBtn.type = 'button';
    setBtn.setAttribute('data-ic', '⚙️');
    setBtn.addEventListener('click', function () { clickIf('themeBtn'); });
    foot.appendChild(setBtn);
    side.appendChild(foot);

    /* 主区：顶栏 → 页头 → 视图 → 状态栏 */
    headEl = el('section', 'hgs-head');
    var left = el('div', 'hgs-head-left');
    titleEl = el('h1', null, PAGE.home[0]);
    subEl = el('p', null, PAGE.home[1]);
    left.appendChild(titleEl);
    left.appendChild(subEl);
    opsEl = el('div', 'hgs-ops');
    headEl.appendChild(left);
    headEl.appendChild(opsEl);

    main.appendChild(topbar);
    main.appendChild(headEl);
    main.appendChild(view);
    if (statusbar) main.appendChild(statusbar);

    app.appendChild(side);
    app.appendChild(main);
    // 注意：上面 main.appendChild(topbar) 已经把 topbar 移出 body，
    // 这里不能再拿 topbar 当参照节点（insertBefore 会抛 NotFoundError，外壳就插不进去了）。
    document.body.insertBefore(app, document.body.firstChild);

    /* 搜索结果页没有 .tab 高亮，靠视图变化补标题 */
    watchView(view);

    built = true;
  }

  function clickIf(id) {
    var b = $(id);
    if (!b) return false;
    b.click();
    return true;
  }

  function focusSearch() {
    var s = $('search');
    if (!s) return;
    s.focus();
    s.select();
  }

  /* ---------- 页头 ---------- */

  function setPage(key) {
    var p = PAGE[key] || PAGE.home;
    if (titleEl) titleEl.textContent = p[0];
    if (subEl) subEl.textContent = p[1];
  }

  function setCount(n) {
    if (!countEl) return;
    countEl.innerHTML = '共 <b>' + esc(n) + '</b> 部';
  }

  /** 非发现页：页头只留标题与计数 */
  function renderPlainOps() {
    if (!opsEl) return;
    opsEl.innerHTML = '';
    countEl = el('span', 'hgs-count');
    opsEl.appendChild(countEl);
    syncCount();
  }

  function syncCount() {
    var n = bridge && bridge.state ? (bridge.state.items || []).length : 0;
    setCount(n);
  }

  /** 发现页：右侧操作区（来源 / 分类 / 搜索 / 隐藏条件 / 下载面板 / 计数） */
  function renderHomeOps() {
    if (!opsEl) return;
    opsEl.innerHTML = '';

    var src = el('label', 'hgs-field', '来源');
    var srcSel = el('select', 'hgs-select');
    var o1 = el('option', null, '红果');
    o1.value = 'hongguo';
    srcSel.appendChild(o1);
    srcSel.disabled = true;   // 目前只有红果一个来源，留着占位以对齐排版
    src.appendChild(srcSel);
    opsEl.appendChild(src);

    var cat = el('label', 'hgs-field', '分类');
    var catSel = el('select', 'hgs-select');
    catSel.id = 'hgsGenreSel';
    GENRES.forEach(function (g) {
      var o = el('option', null, g.name);
      o.value = g.id;
      catSel.appendChild(o);
    });
    catSel.value = S.genre;
    catSel.addEventListener('change', function () {
      S.genre = catSel.value;
      S.theme = '';
      renderHome();
    });
    cat.appendChild(catSel);
    opsEl.appendChild(cat);

    var sBtn = el('button', 'hgs-btn primary', '搜索短剧');
    sBtn.type = 'button';
    sBtn.addEventListener('click', function () {
      var s = $('search');
      if (s && s.value.trim()) clickIf('searchBtn');
      else focusSearch();
    });
    opsEl.appendChild(sBtn);

    var hideBtn = el('button', 'hgs-btn', S.condOff ? '显示条件' : '隐藏条件');
    hideBtn.type = 'button';
    hideBtn.addEventListener('click', function () {
      S.condOff = !S.condOff;
      hideBtn.textContent = S.condOff ? '显示条件' : '隐藏条件';
      var d = $('hgsDisc');
      if (d) d.classList.toggle('cond-off', S.condOff);
    });
    opsEl.appendChild(hideBtn);

    var dlBtn = el('button', 'hgs-btn', '打开下载面板');
    dlBtn.type = 'button';
    dlBtn.addEventListener('click', function () { clickIf('dlMgrBtn') || clickIf('dlBtn'); });
    opsEl.appendChild(dlBtn);

    countEl = el('span', 'hgs-count');
    opsEl.appendChild(countEl);
  }

  /* ---------- 发现短剧页 ---------- */

  function skeleton() {
    return ''
      + '<div class="hgs-disc' + (S.condOff ? ' cond-off' : '') + '" id="hgsDisc">'
      + '<div class="hgs-row hgs-tabs" id="hgsGenres"></div>'
      + '<div class="hgs-row hgs-tabs hgs-boards" id="hgsSorts"></div>'
      + '<div class="hgs-row hgs-chips" id="hgsThemes"></div>'
      + '<div class="hgs-row hgs-sortrow">'
      + '<span class="hgs-lab">完结状态</span>'
      + '<select class="hgs-select" id="hgsStatus"></select>'
      + '<span class="hgs-lab">上架时间</span>'
      + '<select class="hgs-select" id="hgsDays"></select>'
      + '<span class="hgs-hint" id="hgsHint"></span>'
      + '</div>'
      + '<div class="grid" id="grid"></div>'
      + '</div>';
  }

  function renderGenres() {
    var box = $('hgsGenres');
    if (!box) return;
    box.innerHTML = '<span class="hgs-lab">分类</span>';
    GENRES.forEach(function (g) {
      var b = el('button', 'hgs-tab' + (g.id === S.genre ? ' on' : ''), g.name);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (S.genre === g.id) return;
        S.genre = g.id;
        S.theme = '';
        renderHome();
      });
      box.appendChild(b);
    });
    var sel = $('hgsGenreSel');
    if (sel) sel.value = S.genre;
  }

  function renderSorts(items) {
    var box = $('hgsSorts');
    if (!box) return;
    box.innerHTML = '<span class="hgs-lab">榜单</span>';
    items.forEach(function (it) {
      var id = String(it.id || '');
      var name = String(it.name || '');
      if (!name) return;
      var b = el('button', 'hgs-tab' + (id === S.sort ? ' on' : ''), name);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (S.sort === id) return;
        S.sort = id;
        renderSorts(items);
        query();
      });
      box.appendChild(b);
    });
  }

  function renderThemes(items) {
    var box = $('hgsThemes');
    if (!box) return;
    box.innerHTML = '';
    var all = el('button', 'hgs-chip' + (S.theme === '' ? ' on' : ''), '全部');
    all.type = 'button';
    all.addEventListener('click', function () {
      if (S.theme === '') return;
      S.theme = '';
      renderThemes(items);
      query();
    });
    box.appendChild(all);
    items.forEach(function (it) {
      var id = String(it.id || '');
      var name = String(it.name || '');
      if (!name) return;
      var b = el('button', 'hgs-chip' + (id === S.theme ? ' on' : ''), name);
      b.type = 'button';
      b.addEventListener('click', function () {
        S.theme = (S.theme === id) ? '' : id;   // 再点一次取消，等同「全部」
        renderThemes(items);
        query();
      });
      box.appendChild(b);
    });
  }

  function renderSelects(dayItems) {
    var st = $('hgsStatus');
    if (st) {
      st.innerHTML = '';
      STATUS.forEach(function (v) {
        var o = el('option', null, v === '' ? '全部' : v);
        o.value = v;
        st.appendChild(o);
      });
      st.value = S.status;
      st.onchange = function () { S.status = st.value; query(); };
    }
    var dy = $('hgsDays');
    if (dy) {
      dy.innerHTML = '';
      var o0 = el('option', null, '全部');
      o0.value = '';
      dy.appendChild(o0);
      dayItems.forEach(function (it) {
        var o = el('option', null, String(it.name || ''));
        o.value = String(it.id || '');
        dy.appendChild(o);
      });
      dy.value = S.days;
      dy.onchange = function () { S.days = dy.value; query(); };
    }
    var hint = $('hgsHint');
    if (hint) hint.textContent = '点击分类、榜单或主题即时筛选；主题再点一次取消，条件随时可改。';
  }

  function buildQuery(off) {
    var p = new URLSearchParams({ genre: S.genre, sort: S.sort, limit: '60' });
    if (S.theme) p.set('theme', S.theme);
    if (S.status) p.set('status', S.status);
    if (S.days) p.set('days', S.days);
    if (off > 0) {
      p.set('offset', String(off));
      p.set('seen', bridge.seenParam());
    }
    return p.toString();
  }

  async function query() {
    var grid = $('grid');
    if (!grid) return;
    var my = ++S.seq;
    grid.innerHTML = '<div class="loading">加载中…</div>';
    bridge.setStatus('发现页请求中…');
    try {
      var j = await bridge.api('/browse?' + buildQuery(0));
      if (my !== S.seq) return;   // 已有更新的请求在飞，丢弃本次
      var items = j.items || [];
      bridge.state.items = items;
      if (!items.length) {
        grid.innerHTML = '<div class="empty">当前条件下没有作品，换个分类或主题试试。</div>';
        bridge.setStatus('发现页 · 0 部', 'ok');
        setCount(0);
        return;
      }
      grid.innerHTML = items.map(bridge.cardTemplate).join('');
      bridge.bindCards();
      bridge.setStatus('发现页 · ' + items.length + ' 部', 'ok');
      setCount(items.length);
      bridge.resetPaging(items, function () {
        return bridge.fetchPageInto('grid', function () {
          return {
            url: '/browse?' + buildQuery(bridge.inf.offset),
            pick: function (r) { return r.items; },
            offsetOf: function (r) { return r.next_offset; },
          };
        }).then(function () { syncCount(); });
      });
    } catch (e) {
      if (my !== S.seq) return;
      grid.innerHTML = '<div class="empty"><span class="big">⚠️</span><div>'
        + esc((e && e.message) || String(e)) + '</div></div>';
      bridge.setStatus('出错：' + ((e && e.message) || e), 'err');
    }
  }

  /** 拉筛选面板：分类 / 榜单 / 主题 / 上架时间全部来自上游真实接口 */
  async function loadFilters() {
    var rows = [];
    try {
      var j = await bridge.api('/filters?genre=' + encodeURIComponent(S.genre));
      rows = j.rows || [];
    } catch (e) { /* 拿不到就退回内置常量 */ }

    function pick(type) {
      var out = [];
      rows.forEach(function (r) {
        if (r.type !== type) return;
        (r.items || []).forEach(function (it) {
          if (it && it.name && it.id) out.push({ id: String(it.id), name: String(it.name) });
        });
      });
      return out;
    }

    var themes = pick('category_dim_theme');
    var sorts = pick('sort');
    var days = pick('online_time');

    // 换体裁后旧条件可能不再存在，统一回落到合法值
    if (!sorts.length) sorts = SORTS;
    if (!days.length) days = DAYS;
    if (!sorts.some(function (s) { return s.id === S.sort; })) S.sort = sorts[0].id;
    if (!themes.some(function (t) { return t.id === S.theme; })) S.theme = '';
    if (!days.some(function (d) { return d.id === S.days; })) S.days = '';

    renderGenres();
    renderSorts(sorts);
    renderThemes(themes);
    renderSelects(days);
  }

  async function renderHome() {
    bridge = window.__hg;
    if (!bridge) return;
    build();
    setPage('home');
    renderHomeOps();
    var view = $('view');
    if (!view) return;
    view.innerHTML = skeleton();
    await loadFilters();
    await query();
  }

  /* ---------- 其它页：跟随 app.js 的渲染，只同步页头 ---------- */

  /** 由 hg-pages.js 接管的整页（搜索与下载 / 观看记录 / 收藏 / 下载管理 / 红果账号）。
   *  接管期间 watchView 不能再按「搜索」标题去改页头，否则会把整页的页头改乱。 */
  var owned = false;

  function setOwned(v) { owned = !!v; }

  function onTab(tab) {
    owned = false;
    setPage(tab);
    if (tab === 'home') return;   // home 由 renderHome 自己处理
    renderPlainOps();
  }

  /** 视图被 app.js 重绘（搜索 / 翻页 / 错误页）后同步标题与计数 */
  function watchView(view) {
    var mo = new MutationObserver(function () {
      if (owned) return;   // 整页自己管页头与计数
      var h2 = view.querySelector('.section-head h2');
      if (h2) {
        var t = h2.textContent || '';
        if (t.indexOf('搜索') === 0) {
          setPage('search');
          // 搜索页不是 tab，onTab 不会触发，这里把发现页的操作区换成只读计数
          renderPlainOps();
        }
      }
      syncCount();
    });
    mo.observe(view, { childList: true, subtree: true });
  }

  /* ---------- 对外接口（供 patch 后的 app.js 与 hg-pages.js 调用） ---------- */

  window.__hgSkin = {
    ready: true,
    renderHome: renderHome,
    onTab: onTab,
    // 供 hg-pages.js 渲染侧栏整页
    setOwned: setOwned,
    setPage: setPage,
    setCount: setCount,
    ops: function () { return opsEl; },
    clearOps: function () { if (opsEl) opsEl.innerHTML = ''; },
    sideItems: function () { return document.querySelectorAll('.hgs-side .hgs-item'); },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})();
