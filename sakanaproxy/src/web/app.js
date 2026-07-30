'use strict';

// ── Shortcuts ────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

// ── Motion guard ─────────────────────────────────────────────────────────────
const noMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const D = n => noMotion ? 0 : n;          // safe duration
const E = 'power2.out';

gsap.defaults({ ease: E, duration: D(0.5) });

// ── State ────────────────────────────────────────────────────────────────────
let token = sessionStorage.getItem('sakanaAdminToken') || '';
let pollId = null;
let lastData = null;   // cache last overview payload

// ── Boot ─────────────────────────────────────────────────────────────────────
(async () => {
  const session = await getSession(token);
  if (session?.ok) {
    // In local bypass mode the panel opens directly without asking for a token.
    showApp();
  } else {
    token = '';
    sessionStorage.removeItem('sakanaAdminToken');
    showGate();
  }
})();

// ── Ping / Auth ──────────────────────────────────────────────────────────────
async function getSession(t = '') {
  try {
    const headers = {};
    if (t) headers['X-Admin-Token'] = t;
    const r = await fetch('/admin/api/session', { headers });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Gate form
$('gateForm').addEventListener('submit', async e => {
  e.preventDefault();
  const t = $('tokenInput').value.trim();
  const btn = $('gateSubmit'), txt = $('gateSubmitTxt');
  btn.disabled = true; txt.textContent = '検証中…';

  if ((await getSession(t))?.ok) {
    token = t;
    sessionStorage.setItem('sakanaAdminToken', t);
    $('gateError').hidden = true;
    showApp();
  } else {
    $('gateError').textContent = 'トークンが無効です。ADMIN_TOKEN の設定を確認してください。';
    $('gateError').hidden = false;
    gsap.fromTo('#gateCard', { x: -6 }, { x: 6, duration: D(0.08), repeat: 5, yoyo: true, ease: 'none', clearProps: 'x' });
  }

  btn.disabled = false; txt.textContent = 'コンソールへ';
});

// ── Scene transitions ────────────────────────────────────────────────────────
function showGate() {
  $('gate').hidden = false;
  $('app').hidden  = true;
  $('tokenInput').value = '';
  setTimeout(() => $('tokenInput').focus(), 50);
  gsap.fromTo('#gateCard', { y: 24, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: D(0.7), ease: 'power3.out' });
}

function showApp() {
  $('gate').hidden = true;
  $('app').hidden  = false;

  // Entrance timeline
  const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
  tl.fromTo('#nav',     { y: -20, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: D(0.5) })
    .fromTo('.hero',    { autoAlpha: 0 },          { autoAlpha: 1, duration: D(0.6) }, '<0.15')
    .fromTo('.stat',    { y: 18, autoAlpha: 0 },   { y: 0, autoAlpha: 1, stagger: D(0.08) }, '<0.1')
    .fromTo('.meta-strip', { autoAlpha: 0 },        { autoAlpha: 1, duration: D(0.4) }, '<0.15')
    .fromTo('#accounts, #streams', { y: 24, autoAlpha: 0 }, { y: 0, autoAlpha: 1, stagger: D(0.12) }, '<0.1');

  loadAll();
  pollId = setInterval(loadAll, 10_000);
}

// Nav actions
$('logoutBtn').addEventListener('click', () => {
  clearInterval(pollId);
  token = ''; sessionStorage.removeItem('sakanaAdminToken');
  showGate();
});

$('refreshBtn').addEventListener('click', async () => {
  $('refreshBtn').disabled = true;
  await loadAll();
  $('refreshBtn').disabled = false;
});

// ── API wrapper ──────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const h = new Headers(opts.headers || {});
  if (token) h.set('X-Admin-Token', token);
  if (opts.body) h.set('Content-Type', 'application/json');
  const r = await fetch(`/admin/api${path}`, { ...opts, headers: h });
  if (r.status === 401) { clearInterval(pollId); token = ''; sessionStorage.removeItem('sakanaAdminToken'); showGate(); throw new Error('Unauthorized'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// ── Load all ─────────────────────────────────────────────────────────────────
async function loadAll() {
  try {
    pulse('ok');
    const data = await api('/overview');
    lastData = data;
    renderHero(data);
    renderStats(data);
    renderMeta(data);
    renderAccounts(data.accounts);
    renderStreams(data);
    updateFooter(data);
  } catch(e) {
    if (e.message !== 'Unauthorized') { pulse('error'); toast(e.message, 'error'); }
  }
}

// ── Pulse ────────────────────────────────────────────────────────────────────
function pulse(state) {
  const el = $('pollPulse');
  el.className = `nav__pulse ${state}`;
  setTimeout(() => el.className = 'nav__pulse', 2500);
}

// ── Hero ─────────────────────────────────────────────────────────────────────
function renderHero(d) {
  const dot = $('heroDot');
  const lbl = $('healthLabel');
  const ttl = $('heroTitle');

  if (d.health === 'ok') {
    dot.className = 'dot ok'; lbl.textContent = '正常稼働中';
    ttl.textContent = 'SakanaProxy';
  } else if (d.health === 'degraded') {
    dot.className = 'dot warn'; lbl.textContent = 'サービス低下';
    ttl.textContent = '全アカウントクールダウン中';
  } else {
    dot.className = 'dot error'; lbl.textContent = 'サービス利用不可';
    ttl.textContent = '利用可能なアカウントなし';
  }

  $('heroSub').textContent =
    `chat.sakana.ai に接続 · ${d.totals.accounts} 個のアカウント · ` +
    (d.apiKeySet ? 'クライアント API Key 有効' : 'クライアント API Key 不要');

  const badge = $('navHealth');
  badge.textContent = d.health === 'ok' ? '正常' : d.health === 'degraded' ? '低下' : 'オフライン';
  badge.className = `badge ${d.health === 'ok' ? 'ok' : d.health === 'degraded' ? 'warn' : 'error'}`;
}

// ── Stats with GSAP counter animation ────────────────────────────────────────
function animCount(el, to) {
  const from = +(el.dataset.count || 0);
  if (from === to || noMotion) { el.dataset.count = to; el.textContent = to.toLocaleString(); return; }
  el.dataset.count = to;
  const obj = { n: from };
  gsap.to(obj, {
    n: to, duration: D(0.9), ease: 'power2.out',
    onUpdate() { el.textContent = Math.round(obj.n).toLocaleString(); }
  });
}

function renderStats(d) {
  animCount($('statAccounts'), d.totals.accounts);
  animCount($('statActive'),   d.totals.activeAccounts);
  animCount($('statStreams'),   d.totals.activeStreams);
  animCount($('statRequests'), d.metrics.requestsTotal);

  const cd = d.totals.cooldownAccounts;
  $('statAccountsSub').textContent = cd > 0 ? `${cd} 個がクールダウン中` : 'すべて利用可能';
  const rate = d.metrics.requestsTotal
    ? Math.round((1 - d.metrics.requestsErrors / d.metrics.requestsTotal) * 100) : 100;
  $('statActiveSub').textContent = `成功率 ${rate}%`;
  $('statStreamsSub').textContent = d.totals.activeStreams > 0
    ? `現在アクティブ ${d.totals.activeStreams} 件` : '現在アクティブなリクエストなし';
  $('statRequestsSub').textContent =
    `Chat ${d.metrics.requestsChat} / Resp ${d.metrics.requestsResponses}`;
}

function renderMeta(d) {
  $('metaChat').textContent    = d.metrics.requestsChat.toLocaleString();
  $('metaResp').textContent    = d.metrics.requestsResponses.toLocaleString();
  $('metaErr').textContent     = d.metrics.requestsErrors.toLocaleString();
  $('metaLatency').textContent = d.metrics.avgChatInitMs ? `${d.metrics.avgChatInitMs}ms` : '—';
  $('metaModel').textContent   = d.defaultModel;
}

// ── Accounts ─────────────────────────────────────────────────────────────────
function renderAccounts(accounts) {
  const grid  = $('accountList');
  const empty = $('accountEmpty');

  if (!accounts.length) {
    grid.innerHTML = ''; empty.hidden = false; return;
  }
  empty.hidden = true;

  // Diff: only rebuild cards that changed (by fingerprint of key fields)
  const newKeys = accounts.map(a => accountKey(a));
  const oldCards = [...grid.children];

  // Simple strategy: if count or any key differs, full re-render
  const needRebuild = oldCards.length !== accounts.length ||
    oldCards.some((c, i) => c.dataset.key !== newKeys[i]);

  if (!needRebuild) {
    // Just update the status badge & color bar in place
    accounts.forEach((acc, i) => {
      const card = oldCards[i];
      const { barCls, statusCls, statusTxt } = accountStatus(acc);
      card.querySelector('.acc-card__bar').className = `acc-card__bar ${barCls}`;
      card.querySelector('.acc-status').className    = `acc-status ${statusCls}`;
      card.querySelector('.acc-status').textContent  = statusTxt;
      card.dataset.key = newKeys[i];
    });
    return;
  }

  // Full rebuild with stagger animation
  grid.innerHTML = '';
  accounts.forEach((acc, i) => {
    const card = buildAccountCard(acc, newKeys[i]);
    grid.appendChild(card);
    if (!noMotion) {
      gsap.fromTo(card, { y: 20, autoAlpha: 0 }, {
        y: 0, autoAlpha: 1, duration: D(0.45), delay: i * D(0.07), ease: 'power2.out'
      });
    }
  });
}

function accountKey(acc) {
  return [
    acc.id, acc.label, acc.email, acc.fingerprint,
    acc.inUse, acc.cooldown?.reason, acc.cooldown?.remainingMs > 0,
    acc.lastTest?.valid, acc.lastTest?.testedAt
  ].join('|');
}

function accountStatus(acc) {
  if (acc.cooldown)  return { barCls: 'cooldown', statusCls: 'cooldown', statusTxt: `クールダウン中 (${Math.ceil(acc.cooldown.remainingMs / 60000)}m)` };
  if (acc.inUse)     return { barCls: 'inuse',    statusCls: 'inuse',    statusTxt: 'リクエスト中' };
  if (acc.lastTest) {
    return acc.lastTest.valid
      ? { barCls: 'valid',   statusCls: 'valid',   statusTxt: '有効' }
      : { barCls: 'invalid', statusCls: 'invalid', statusTxt: 'Cookie 無効' };
  }
  return { barCls: '', statusCls: '', statusTxt: '未検証' };
}

function buildAccountCard(acc, key) {
  const { barCls, statusCls, statusTxt } = accountStatus(acc);

  // Cookie 状态行
  let cookieState, cookieStateText, cookieLatency = '';
  if (acc.inUse) {
    cookieState = 'unknown'; cookieStateText = 'リクエスト進行中…';
  } else if (acc.lastTest) {
    if (acc.lastTest.valid) {
      cookieState = 'valid';
      cookieStateText = acc.lastTest.username ? `有効 · ${esc(acc.lastTest.username)}` : '有効';
    } else {
      cookieState = 'invalid'; cookieStateText = '無効または匿名';
    }
    cookieLatency = `${acc.lastTest.latencyMs}ms`;
  } else {
    cookieState = 'unknown'; cookieStateText = '未検証';
  }

  // 上次验证时间
  const testedAt = acc.lastTest
    ? timeAgo(acc.lastTest.testedAt)
    : '—';

  // 冷却剩余
  const cooldownRow = acc.cooldown
    ? `<div class="acc-row">
         <span class="acc-row__key">クールダウン理由</span>
         <span class="acc-row__val dim">${esc(acc.cooldown.reason)} · ${Math.ceil(acc.cooldown.remainingMs / 60000)}m 後に復旧</span>
       </div>`
    : '';

  const card = document.createElement('article');
  card.className   = 'acc-card';
  card.dataset.id  = acc.id;
  card.dataset.key = key;
  card.setAttribute('role', 'listitem');

  card.innerHTML = `
    <div class="acc-card__bar ${barCls}"></div>
    <div class="acc-card__body">
      <div class="acc-card__head">
        <span class="acc-card__label" title="${esc(acc.label)}">${esc(acc.label)}</span>
        <span class="acc-status ${statusCls}">${statusTxt}</span>
      </div>

      <div class="acc-rows">
        <!-- Cookie 状态 -->
        <div class="acc-cookie-row">
          <span class="acc-row__key" style="font-size:13px;color:var(--text-3)">Cookie ステータス</span>
          <span class="acc-cookie-status ${cookieState}">
            <span class="dot-sm"></span>
            ${cookieStateText}
            ${cookieLatency ? `<span class="acc-cookie-latency">${cookieLatency}</span>` : ''}
          </span>
        </div>

        <div class="acc-row">
          <span class="acc-row__key">フィンガープリント</span>
          <span class="acc-row__val">${acc.fingerprint || '—'}</span>
        </div>
        <div class="acc-row">
          <span class="acc-row__key">メール</span>
          <span class="acc-row__val dim">${acc.email ? esc(acc.email) : '—'}</span>
        </div>
        <div class="acc-row">
          <span class="acc-row__key">最終検証</span>
          <span class="acc-row__val dim">${testedAt}</span>
        </div>
        <div class="acc-row">
          <span class="acc-row__key">追加日時</span>
          <span class="acc-row__val dim">${acc.createdAt ? fmtDate(acc.createdAt) : '—'}</span>
        </div>
        ${cooldownRow}
      </div>
    </div>

    <div class="acc-card__foot">
      <button class="btn btn--sand btn--sm" data-action="test" data-id="${acc.id}">Cookie を検証</button>
      ${acc.cooldown ? `<button class="btn btn--sand btn--sm" data-action="uncool" data-id="${acc.id}">クールダウン解除</button>` : ''}
      <button class="btn btn--sand btn--sm" data-action="del" data-id="${acc.id}"
              style="color:var(--crimson);margin-left:auto">削除</button>
    </div>
  `;

  return card;
}

// Account card button delegation
$('accountList').addEventListener('click', async e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'test')   await doTest(id, btn);
  if (action === 'uncool') await doUncool(id, btn);
  if (action === 'del')    await doDel(id, btn);
});
$('accountEmpty').addEventListener('click', e => {
  if (e.target.closest('#emptyAddBtn')) openModal();
});

async function doTest(id, btn) {
  btn.disabled = true; btn.textContent = '検証中…';
  try {
    const r = await api(`/accounts/${id}/test`, { method: 'POST' });
    if (r.valid) toast(`✓ Cookie 有効 (${r.latencyMs}ms)${r.username ? ' · ' + r.username : ''}`, 'success');
    else          toast(`✗ Cookie 無効または匿名ユーザー (${r.latencyMs}ms)`, 'error');
    // Refresh cards to show updated lastTest
    await loadAll();
  } catch(e) { toast(`検証失敗: ${e.message}`, 'error'); }
  finally { btn.disabled = false; btn.textContent = 'Cookie を検証'; }
}

async function doUncool(id, btn) {
  btn.disabled = true;
  try { await api(`/accounts/${id}/cooldown/clear`, { method: 'POST' }); toast('クールダウンを解除しました'); await loadAll(); }
  catch(e) { toast(`失敗: ${e.message}`, 'error'); btn.disabled = false; }
}

async function doDel(id, btn) {
  if (!confirm('このアカウントを削除してもよろしいですか？削除後はプロキシでこのセッションを利用できなくなります。この操作は元に戻せません。')) return;
  btn.disabled = true;
  try { await api(`/accounts/${id}`, { method: 'DELETE' }); toast('アカウントを削除しました'); await loadAll(); }
  catch(e) { toast(`削除失敗: ${e.message}`, 'error'); btn.disabled = false; }
}

// ── Streams ──────────────────────────────────────────────────────────────────
async function renderStreams(overview) {
  const n = overview.totals.activeStreams;
  $('streamCountBadge').textContent = `アクティブ ${n} 件`;

  if (n === 0) {
    $('streamList').innerHTML = ''; $('streamEmpty').hidden = false; return;
  }
  $('streamEmpty').hidden = true;

  try {
    const { streams } = await api('/streams');
    const list = $('streamList');
    list.innerHTML = '';
    streams.forEach(s => {
      const el = document.createElement('div');
      el.className = 'stream-item'; el.setAttribute('role', 'listitem');
      el.innerHTML = `
        <div class="stream-item__left">
          <span class="stream-item__id">${esc(s.id)}</span>
          <span class="stream-item__meta">
            <span>モデル: ${esc(s.model || '—')}</span>
            <span>実行時間: ${fmtDur(Math.floor(s.ageMs / 1000))}</span>
            <span>アカウント: ${s.accountId.slice(0, 8)}…</span>
          </span>
        </div>
        <button class="btn btn--sand btn--sm" data-stream="${esc(s.id)}">終了</button>
      `;
      list.appendChild(el);
    });
  } catch { /* silently ignore */ }
}

$('streamList').addEventListener('click', async e => {
  const btn = e.target.closest('[data-stream]');
  if (!btn) return;
  const id = btn.dataset.stream;
  btn.disabled = true; btn.textContent = '…';
  try {
    await api(`/streams/${id}/stop`, { method: 'POST' });
    toast('終了リクエストを送信しました', 'info');
    setTimeout(loadAll, 600);
  } catch(e) { toast(`終了失敗: ${e.message}`, 'error'); btn.disabled = false; btn.textContent = '終了'; }
});

// ── Footer ───────────────────────────────────────────────────────────────────
function updateFooter(d) {
  $('navUptime').textContent = fmtDur(d.metrics.uptimeSeconds);
  $('footMeta').textContent  =
    `Uptime ${fmtDur(d.metrics.uptimeSeconds)} · Cache ${d.cache.size} items · Server ${new Date(d.serverTime).toLocaleTimeString()}`;
}

// ── Add Account Modal ────────────────────────────────────────────────────────
const modal = $('modal');

function openModal() {
  modal.hidden = false;
  $('cookieInput').value = $('labelInput').value = $('emailInput').value = '';
  $('modalError').hidden = true; $('modalHint').hidden = true;
  setTimeout(() => $('cookieInput').focus(), 30);
  gsap.fromTo('#modalScrim', { autoAlpha: 0 }, { autoAlpha: 1, duration: D(0.35) });
  gsap.fromTo('#modalPanel', { y: 28, autoAlpha: 0, scale: 0.97 },
                              { y: 0,  autoAlpha: 1, scale: 1, duration: D(0.45), ease: 'back.out(1.3)' });
}

function closeModal() {
  gsap.to('#modalScrim', { autoAlpha: 0, duration: D(0.25) });
  gsap.to('#modalPanel', { y: 18, autoAlpha: 0, scale: 0.97, duration: D(0.3),
    onComplete() { modal.hidden = true; }});
}

$('addBtn').addEventListener('click', openModal);
$('modalClose').addEventListener('click', closeModal);
$('modalCancel').addEventListener('click', closeModal);
$('modalScrim').addEventListener('click', closeModal);
window.addEventListener('keydown', e => { if (e.key === 'Escape' && !modal.hidden) closeModal(); });

$('addForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('modalSubmit');
  btn.disabled = true; btn.textContent = '送信中…';
  $('modalError').hidden = true; $('modalHint').hidden = true;

  try {
    const r = await api('/accounts', {
      method: 'POST',
      body: JSON.stringify({
        cookie: $('cookieInput').value,
        label:  $('labelInput').value.trim(),
        email:  $('emailInput').value.trim(),
      })
    });

    const v = r.validation;
    if (v.valid) {
      $('modalHintTxt').textContent = `追加・検証完了 · ユーザー: ${v.username || '—'} · レイテンシ ${v.latencyMs || '—'}ms`;
      $('modalHint').hidden = false;
      toast(`アカウントを追加しました: ${v.username || '—'}`, 'success');
      await loadAll();
      setTimeout(closeModal, 1800);
    } else {
      // Added but cookie invalid
      $('modalError').textContent = 'Cookie は保存されましたが、検証で無効または匿名ユーザーと判定されました。Cookie が正しいか確認してください。';
      $('modalError').hidden = false;
      await loadAll();
    }
  } catch(e) {
    $('modalError').textContent = e.message;
    $('modalError').hidden = false;
    gsap.fromTo('#modalPanel', { x: -6 }, { x: 6, duration: D(0.08), repeat: 4, yoyo: true, ease: 'none', clearProps: 'x' });
  } finally {
    btn.disabled = false; btn.textContent = '追加して検証';
  }
});

// ── Toast ────────────────────────────────────────────────────────────────────
function toast(msg, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast toast--${type}`;
  el.textContent = msg;
  $('toasts').appendChild(el);

  const tl = gsap.timeline();
  tl.fromTo(el, { x: 48, autoAlpha: 0 }, { x: 0, autoAlpha: 1, duration: D(0.4), ease: 'back.out(1.2)' })
    .to(el, { autoAlpha: 0, x: 16, duration: D(0.3), ease: 'power2.in' }, '+=3.2')
    .call(() => el.remove());
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#039;');
}

function fmtDur(sec) {
  if (!sec || sec < 0) return '0s';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtDate(dt) {
  // dt is like "2026-07-26 18:52:17" (SQLite default)
  try { return new Date(dt.replace(' ', 'T') + 'Z').toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }); }
  catch { return dt; }
}

function timeAgo(ts) {
  if (!ts) return '—';
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 10)   return 'たった今';
  if (sec < 60)   return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec/60)}分前`;
  return `${Math.floor(sec/3600)}時間前`;
}
