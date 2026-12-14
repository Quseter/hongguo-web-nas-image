/* 下载管理面板
 *
 * 独立于 app.js：只读 localStorage 里的 hg_api / hg_key，不触碰 app.js 的任何状态，
 * 因此与上游原有的「⤓ 下载进度」互不干扰。
 *
 * 两个页签：
 *   任务    —— 服务端任务表：取消 / 重试失败集 / 移除记录
 *   已下载  —— 扫描下载目录：按剧列出已落盘的集，可删单集或整部剧
 */
(function () {
  'use strict';

  const API_BASE = localStorage.getItem('hg_api') || location.origin;
  let API_KEY = localStorage.getItem('hg_key') || '';

  /* ---------- 工具 ---------- */

  function api(p, opts) {
    const o = opts || {};
    const sep = p.includes('?') ? '&' : '?';
    const url = API_BASE + p + (API_KEY ? sep + 'api_key=' + encodeURIComponent(API_KEY) : '');
    const headers = Object.assign({}, o.headers || {});
    if (API_KEY) headers['x-api-key'] = API_KEY;
    return fetch(url, Object.assign({}, o, { headers: headers })).then(function (res) {
      return res.text().then(function (text) {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
        if (!res.ok) {
          const detail = (data && (data.detail || data.message)) || ('HTTP ' + res.status);
          throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
        }
        return data;
      });
    });
  }

  function post(p, payload) {
    return api(p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtSize(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }

  const STATUS_TEXT = {
    running: '下载中',
    done: '已完成',
    failed: '全部失败',
    cancelled: '已取消',
  };

  /* ---------- 状态 ---------- */

  let modal = null;
  let bodyEl = null;
  let msgEl = null;
  let tab = 'tasks';
  let timer = null;
  let loading = false;

  /* ---------- 骨架 ---------- */

  function build() {
    if (modal !== null) return;
    modal = document.createElement('div');
    modal.id = 'dlMgrModal';
    modal.className = 'dlm-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="dlm-panel" role="dialog" aria-label="下载管理">'
      + '<div class="dlm-head">'
      + '<h3>下载管理</h3>'
      + '<div class="dlm-tabs">'
      + '<button type="button" data-tab="tasks" class="on">任务</button>'
      + '<button type="button" data-tab="files">已下载</button>'
      + '</div>'
      + '<button type="button" class="icon-btn" data-act="close" title="关闭">✕</button>'
      + '</div>'
      + '<div class="dlm-msg" id="dlMgrMsg"></div>'
      + '<div class="dlm-body" id="dlMgrBody"></div>'
      + '<div class="dlm-foot">'
      + '<button type="button" class="btn" data-act="refresh">刷新</button>'
      + '<button type="button" class="btn primary" data-act="close">关闭</button>'
      + '</div>'
      + '</div>';
    document.body.appendChild(modal);
    bodyEl = modal.querySelector('#dlMgrBody');
    msgEl = modal.querySelector('#dlMgrMsg');

    modal.addEventListener('click', function (ev) {
      const t = ev.target;
      if (t === modal) { close(); return; }
      const el = t.closest ? t.closest('[data-act],[data-tab]') : null;
      if (el === null) return;
      if (el.dataset.tab) { switchTab(el.dataset.tab); return; }
      handle(el.dataset.act, el.dataset);
    });
  }

  function say(text, isErr) {
    if (msgEl === null) return;
    msgEl.textContent = text || '';
    msgEl.className = 'dlm-msg' + (text ? ' show' : '') + (isErr ? ' err' : '');
  }

  /* ---------- 渲染 ---------- */

  function renderTasks(tasks) {
    if (!tasks || tasks.length === 0) {
      return '<div class="dlm-empty">暂无下载任务。<br>在剧集页面点「下载」即可发起批量下载。</div>';
    }
    return tasks.map(function (t) {
      const st = t.status || '';
      const total = Number(t.total) || 0;
      const done = Number(t.done) || 0;
      const pct = total > 0 ? Math.round(done / total * 100) : 0;
      const failed = Array.isArray(t.failed) ? t.failed : [];
      let ops = '';
      if (st === 'running') {
        ops += '<button type="button" class="btn" data-act="cancel" data-id="' + esc(t.id) + '">取消</button>';
      } else {
        if (failed.length > 0) {
          ops += '<button type="button" class="btn" data-act="retry" data-id="' + esc(t.id) + '">重试失败集</button>';
        }
        ops += '<button type="button" class="btn" data-act="remove" data-id="' + esc(t.id) + '">移除记录</button>';
      }
      const failHtml = failed.length > 0
        ? '<ul class="dlm-fail">' + failed.map(function (f) {
          return '<li>第 ' + esc(f.index) + ' 集：' + esc(f.error || '未知原因')
            + '（已重试 ' + (Number(f.retries) || 0) + ' 次）</li>';
        }).join('') + '</ul>'
        : '';
      return '<div class="dlm-card">'
        + '<div class="dlm-row"><b>' + esc(t.title || t.series_id) + '</b>'
        + '<span class="dlm-badge dlm-' + esc(st) + '">' + esc(STATUS_TEXT[st] || st) + '</span></div>'
        + '<div class="dlm-sub">' + done + ' / ' + total + ' 集 · ' + pct + '%</div>'
        + '<div class="dlm-bar"><i style="width:' + pct + '%"></i></div>'
        + failHtml
        + '<div class="dlm-ops">' + ops + '</div>'
        + '</div>';
    }).join('');
  }

  function renderFiles(data) {
    const list = (data && data.series) || [];
    if (list.length === 0) {
      return '<div class="dlm-empty">下载目录里还没有成品。'
        + (data && data.root ? '<br><span class="dlm-path">' + esc(data.root) + '</span>' : '')
        + '</div>';
    }
    return list.map(function (s) {
      const files = Array.isArray(s.files) ? s.files : [];
      const rows = files.map(function (f) {
        return '<li>'
          + '<span class="dlm-fname">' + esc(f.name) + '</span>'
          + '<span class="dlm-dim">' + fmtSize(f.size) + (f.has_nfo ? '' : ' · 缺 nfo') + '</span>'
          + '<button type="button" class="dlm-x" data-act="delfile" data-dir="' + esc(s.name)
          + '" data-index="' + esc(f.index) + '">删除</button>'
          + '</li>';
      }).join('');
      return '<div class="dlm-card">'
        + '<div class="dlm-row"><b>' + esc(s.display || s.name) + '</b>'
        + '<span class="dlm-tag' + (s.has_tvshow_nfo ? ' on' : '') + '">tvshow</span>'
        + (s.season ? '<span class="dlm-tag' + (s.has_season_nfo ? ' on' : '') + '">season</span>' : '')
        + '<span class="dlm-tag' + (s.has_poster ? ' on' : '') + '">封面</span></div>'
        + '<div class="dlm-sub">' + s.count + ' 集 · ' + fmtSize(s.total_size) + '</div>'
        + '<details class="dlm-files"><summary>查看集列表</summary><ul>' + rows + '</ul></details>'
        + '<div class="dlm-ops">'
        + '<button type="button" class="btn danger" data-act="delall" data-dir="' + esc(s.name) + '">'
        + (s.season ? '删除这一季' : '删除整部剧') + '</button>'
        + '</div>'
        + '</div>';
    }).join('');
  }

  /* ---------- 数据 ---------- */

  function load() {
    if (loading) return Promise.resolve();
    loading = true;
    API_KEY = localStorage.getItem('hg_key') || '';
    const req = tab === 'tasks' ? api('/download/tasks') : api('/download/files');
    return req.then(function (j) {
      if (tab === 'tasks') {
        bodyEl.innerHTML = renderTasks(j.tasks);
      } else {
        bodyEl.innerHTML = renderFiles(j);
      }
    }).catch(function (e) {
      bodyEl.innerHTML = '<div class="dlm-empty">读取失败：' + esc(e.message) + '</div>';
    }).then(function () {
      loading = false;
      schedulePoll();
    });
  }

  function schedulePoll() {
    if (timer !== null) { clearInterval(timer); timer = null; }
    if (modal === null || modal.hidden) return;
    // 只在「任务」页签且确有进行中的任务时轮询，避免空转
    if (tab !== 'tasks') return;
    if (bodyEl === null || bodyEl.querySelector('.dlm-running') === null) {
      if (bodyEl !== null && bodyEl.innerHTML.indexOf('下载中') === -1) return;
    }
    timer = setInterval(load, 2500);
  }

  function switchTab(next) {
    tab = next === 'files' ? 'files' : 'tasks';
    const btns = modal.querySelectorAll('.dlm-tabs button');
    for (let i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].dataset.tab === tab);
    }
    say('');
    load();
  }

  /* ---------- 操作 ---------- */

  function handle(act, d) {
    if (act === 'close') { close(); return; }
    if (act === 'refresh') { say(''); load(); return; }

    if (act === 'cancel') {
      say('正在取消…');
      post('/download/task/cancel', { id: d.id })
        .then(function () { say('已取消：正在跑的集下完即停，其余不再开始。'); return load(); })
        .catch(function (e) { say('取消失败：' + e.message, true); });
      return;
    }
    if (act === 'retry') {
      say('正在重试…');
      post('/download/task/retry', { id: d.id })
        .then(function () { say('已重新排队。'); return load(); })
        .catch(function (e) { say('重试失败：' + e.message, true); });
      return;
    }
    if (act === 'remove') {
      post('/download/task/remove', { id: d.id })
        .then(function () { say('记录已移除（磁盘上的成品保留）。'); return load(); })
        .catch(function (e) { say('移除失败：' + e.message, true); });
      return;
    }
    if (act === 'delfile') {
      const idx = Number(d.index);
      if (!window.confirm('确定删除「' + d.dir + '」第 ' + idx + ' 集？\n该文件将从 NAS 上永久删除，无法恢复。')) return;
      post('/download/files/delete', { dir: d.dir, index: idx })
        .then(function () { say('已删除第 ' + idx + ' 集。'); return load(); })
        .catch(function (e) { say('删除失败：' + e.message, true); });
      return;
    }
    if (act === 'delall') {
      if (!window.confirm('确定删除「' + d.dir + '」？\n该目录下的全部视频与元数据将被永久删除，无法恢复。')) return;
      post('/download/files/delete', { dir: d.dir })
        .then(function () { say('已删除。'); return load(); })
        .catch(function (e) { say('删除失败：' + e.message, true); });
    }
  }

  /* ---------- 开关 ---------- */

  function open() {
    build();
    modal.hidden = false;
    say('');
    load();
  }

  function close() {
    if (modal !== null) modal.hidden = true;
    if (timer !== null) { clearInterval(timer); timer = null; }
  }

  function injectButton() {
    const dlBtn = document.getElementById('dlBtn');
    if (dlBtn === null || document.getElementById('dlMgrBtn') !== null) return;
    const btn = document.createElement('button');
    btn.id = 'dlMgrBtn';
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.title = '下载管理';
    btn.innerHTML = '<span aria-hidden="true">🗂</span>';
    btn.addEventListener('click', open);
    dlBtn.parentNode.insertBefore(btn, dlBtn.nextSibling);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectButton);
  } else {
    injectButton();
  }
})();
