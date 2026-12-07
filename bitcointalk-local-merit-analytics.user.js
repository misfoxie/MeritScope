// ==UserScript==
// @name         MeritScope — BitcoinTalk Local Merit Analytics
// @namespace    https://bitcointalk.org/local-merit-stats
// @version      1.2.0
// @description  Local board merit analytics for BitcoinTalk: tracks Merit Received, sMerit Generated, Merit Sent, and Return Rate per member using the full Ninjastic.space merit archive.
// @author       misfoxie
// @match        https://bitcointalk.org/*
// @match        http://bitcointalk.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        GM_addValueChangeListener
// @connect      api.ninjastic.space
// @run-at       document-end
// @noframes
// ==/UserScript==

/*
 * HOW IT WORKS
 * ------------
 * 1. You pick your local board once (menu: "Local Merit: Settings", or click the pill).
 * 2. The script downloads EVERY merit transaction made on posts in that board
 *    (and its child boards) from https://api.ninjastic.space/merits, 1000 per request,
 *    newest -> oldest. Progress is checkpointed, so a big board can be resumed.
 * 3. The raw transactions are cached locally (GM storage). Afterwards only NEW merits
 *    are fetched (incremental update every N hours, default 3).
 * 4. From the raw transactions it calculates, per user:
 *      Earned = sMerit received for posts inside the local board
 *      Sent   = sMerit the user gave to posts inside the local board
 *    plus tx counts, unique senders/receivers, rank, and last-N-days numbers.
 */

(function () {
  'use strict';

  // ------------------------------------------------------------------ constants
  const API = 'https://api.ninjastic.space';
  const PAGE = 1000;               // max page size accepted by the API
  const DATA_VERSION = 1;
  const REQUEST_GAP_MS = 350;      // be polite to the API
  const LOCK_TTL_MS = 90 * 1000;
  const TAB_ID = Math.random().toString(36).slice(2);

  // Fallback list (used if the /boards API can't be loaded). [id, name]
  const FALLBACK_BOARDS = [
    [241, 'العربية (Arabic)'], [191, 'Bahasa Indonesia (Indonesian)'], [30, '中文 (Chinese)'],
    [201, 'Hrvatski (Croatian)'], [16, 'Deutsch (German)'], [79, 'Nederlands (Dutch)'],
    [27, 'Español (Spanish)'], [13, 'Français'], [120, 'Ελληνικά (Greek)'], [95, 'עברית (Hebrew)'],
    [89, 'India'], [28, 'Italiano (Italian)'], [252, '日本語 (Japanese)'], [82, '한국어 (Korean)'],
    [275, 'Nigeria (Naija)'], [219, 'Pilipinas'], [142, 'Polski'], [29, 'Português (Portuguese)'],
    [108, 'Română (Romanian)'], [10, 'Русский (Russian)'], [45, 'Skandinavisk'], [133, 'Türkçe (Turkish)'],
    [11, 'Other languages/locations'],
  ];

  const DEFAULT_CFG = {
    boardId: 0,
    boardName: '',
    childBoards: true,
    refreshHours: 3,
    periodDays: 30,
    showInPosts: true,
    showOnProfile: true,
  };

  // ------------------------------------------------------------------ helpers
  const isTest = typeof globalThis !== 'undefined' && !!globalThis.__LBM_TEST__;
  const cfg = Object.assign({}, DEFAULT_CFG, GM_getValue('cfg', {}));
  const saveCfg = () => GM_setValue('cfg', Object.assign({}, cfg));
  const dataKey = () => `data_${cfg.boardId}_${cfg.childBoards ? 1 : 0}`;
  const lockKey = () => `lock_${dataKey()}`;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const iso = (sec) => new Date(sec * 1000).toISOString();
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const shortBoard = () => (cfg.boardName || `Board ${cfg.boardId}`).replace(/\s*\(.*\)\s*$/, '') || cfg.boardName;

  function ago(ms) {
    if (!ms) return 'never';
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  }

  // ------------------------------------------------------------------ network
  function httpGetJSON(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 120000,
        headers: { Accept: 'application/json' },
        onload: (r) => {
          if (r.status === 429 || r.status >= 500) return reject(new Error(`HTTP ${r.status}`));
          try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error(`Bad JSON (HTTP ${r.status})`)); }
        },
        onerror: () => reject(new Error('Network error')),
        ontimeout: () => reject(new Error('Request timed out')),
      });
    });
  }

  async function getJSON(url, tries = 5) {
    let lastErr;
    for (let i = 0; i < tries; i++) {
      try { return await httpGetJSON(url); } catch (e) {
        lastErr = e;
        await sleep(3000 * Math.pow(2, i));
      }
    }
    throw lastErr;
  }

  async function fetchMerits(params) {
    const qs = new URLSearchParams(params).toString();
    const j = await getJSON(`${API}/merits?${qs}`);
    if (!j || j.result !== 'success' || !j.data) throw new Error((j && j.message) || 'API error');
    return j.data; // { total_results, merits: [...] }
  }

  async function fetchBoards() {
    const cached = GM_getValue('boards_cache', null);
    if (cached && Date.now() - cached.ts < 7 * 86400e3) return cached.list;
    try {
      const j = await getJSON(`${API}/boards`, 2);
      const list = [];
      const walk = (nodes, depth, path) => (nodes || []).forEach((n) => {
        list.push({ id: n.value, name: n.title, depth, path: path.concat(n.title) });
        walk(n.children, depth + 1, path.concat(n.title));
      });
      walk(j.data, 0, []);
      if (list.length) GM_setValue('boards_cache', { ts: Date.now(), list });
      return list;
    } catch (e) {
      return FALLBACK_BOARDS.map(([id, name]) => ({ id, name, depth: 0, path: [name] }));
    }
  }

  // ------------------------------------------------------------------ data store
  // A record is a compact array: [timeSec, amount, senderUid, receiverUid, postId]
  const recKey = (r) => `${r[0]}|${r[2]}|${r[3]}|${r[4]}|${r[1]}`;

  function emptyData() {
    return {
      v: DATA_VERSION, board: cfg.boardId, child: !!cfg.childBoards,
      complete: false,  // full history downloaded?
      cursor: null,     // oldest timestamp reached during full download (sec)
      newest: null,     // newest timestamp in cache (sec)
      total: 0,         // total_results reported by API at start (for progress)
      recs: [], names: {}, updatedAt: 0,
    };
  }
  function loadData() {
    const d = GM_getValue(dataKey(), null);
    return d && d.v === DATA_VERSION && d.board === cfg.boardId ? d : emptyData();
  }
  const saveData = (d) => GM_setValue(dataKey(), d);

  function keysWhere(recs, pred) {
    const s = new Set();
    for (let i = 0; i < recs.length; i++) if (pred(recs[i])) s.add(recKey(recs[i]));
    return s;
  }

  function toRec(m) {
    return [Math.floor(Date.parse(m.date) / 1000), Number(m.amount) || 0,
      Number(m.sender_uid) || 0, Number(m.receiver_uid) || 0, Number(m.post_id) || 0];
  }

  // --- cross-tab lock so two tabs don't download at the same time
  function tryLock() {
    const l = GM_getValue(lockKey(), null);
    if (l && l.id !== TAB_ID && Date.now() - l.ts < LOCK_TTL_MS) return false;
    GM_setValue(lockKey(), { id: TAB_ID, ts: Date.now() });
    return true;
  }
  const heartbeat = () => GM_setValue(lockKey(), { id: TAB_ID, ts: Date.now() });
  function unlock() {
    const l = GM_getValue(lockKey(), null);
    if (l && l.id === TAB_ID) GM_deleteValue(lockKey());
  }

  function baseParams(d) {
    const p = { board: d.board, limit: PAGE };
    if (d.child) p.child_boards = 'true';
    return p;
  }

  /** Full history download, newest -> oldest, resumable through d.cursor. */
  async function syncOlder(d, onProgress) {
    let pages = 0;
    while (!d.complete) {
      const params = baseParams(d);
      if (d.cursor != null) params.before_date = iso(d.cursor); // inclusive -> dedupe below
      const data = await fetchMerits(params);
      heartbeat();
      if (d.cursor == null) d.total = data.total_results || 0;

      const seen = d.cursor == null ? new Set() : keysWhere(d.recs, (r) => r[0] === d.cursor);
      let added = 0;
      let minT = null;
      for (const m of data.merits) {
        const r = toRec(m);
        const k = recKey(r);
        if (seen.has(k)) continue;
        seen.add(k);
        d.recs.push(r);
        added++;
        // walking backwards in time: keep the newest known name
        if (r[2] && d.names[r[2]] == null) d.names[r[2]] = m.sender;
        if (r[3] && d.names[r[3]] == null) d.names[r[3]] = m.receiver;
        if (d.newest == null || r[0] > d.newest) d.newest = r[0];
        if (minT == null || r[0] < minT) minT = r[0];
      }

      if (data.merits.length < PAGE) d.complete = true;
      else if (added === 0) d.cursor = d.cursor - 1; // >1000 merits in one second (practically impossible)
      else d.cursor = minT;

      pages++;
      if (pages % 5 === 0 || d.complete) saveData(d);
      onProgress && onProgress(d);
      if (!d.complete) await sleep(REQUEST_GAP_MS);
    }
  }

  /** Incremental update: everything newer than d.newest. */
  async function syncNewer(d, onProgress) {
    if (d.newest == null) { d.updatedAt = Date.now(); return 0; }
    const since = d.newest - 2;
    const seen = keysWhere(d.recs, (r) => r[0] >= since);
    const fresh = [];
    const freshNames = {};
    let before = null;
    for (let guard = 0; guard < 10000; guard++) {
      const params = baseParams(d);
      params.after_date = iso(since);
      if (before != null) params.before_date = iso(before);
      const data = await fetchMerits(params);
      heartbeat();
      let added = 0;
      let minT = null;
      for (const m of data.merits) {
        const r = toRec(m);
        if (r[0] < since) continue;
        const k = recKey(r);
        if (seen.has(k)) continue;
        seen.add(k);
        fresh.push(r);
        added++;
        if (r[2] && freshNames[r[2]] == null) freshNames[r[2]] = m.sender;   // newest first
        if (r[3] && freshNames[r[3]] == null) freshNames[r[3]] = m.receiver;
        if (minT == null || r[0] < minT) minT = r[0];
      }
      onProgress && onProgress(d, fresh.length);
      if (data.merits.length < PAGE) break;
      before = added === 0 ? (before == null ? d.newest : before) - 1 : minT;
      await sleep(REQUEST_GAP_MS);
    }
    for (let i = fresh.length - 1; i >= 0; i--) {
      d.recs.push(fresh[i]);
      if (fresh[i][0] > d.newest) d.newest = fresh[i][0];
    }
    Object.assign(d.names, freshNames);
    d.updatedAt = Date.now();
    return fresh.length;
  }

  // ------------------------------------------------------------------ stats
  let statsCache = null;
  function buildStats(d) {
    if (statsCache && statsCache.d === d && statsCache.n === d.recs.length) return statsCache.s;
    const since = Date.now() / 1000 - cfg.periodDays * 86400;
    const users = new Map();
    const get = (uid) => {
      let u = users.get(uid);
      if (!u) {
        u = { recv: 0, recvTx: 0, sent: 0, sentTx: 0, recvP: 0, sentP: 0,
          from: new Set(), to: new Set(), firstRecv: 0, lastRecv: 0, lastSent: 0 };
        users.set(uid, u);
      }
      return u;
    };
    let totalMerit = 0;
    for (const [t, a, su, ru] of d.recs) {
      totalMerit += a;
      const R = get(ru);
      R.recv += a; R.recvTx++; R.from.add(su);
      if (t >= since) R.recvP += a;
      if (!R.firstRecv || t < R.firstRecv) R.firstRecv = t;
      if (t > R.lastRecv) R.lastRecv = t;
      const S = get(su);
      S.sent += a; S.sentTx++; S.to.add(ru);
      if (t >= since) S.sentP += a;
      if (t > S.lastSent) S.lastSent = t;
    }
    const rank = (field) => {
      const arr = [...users.entries()].filter(([, u]) => u[field] > 0).sort((a, b) => b[1][field] - a[1][field]);
      const m = new Map();
      let prev = null; let pos = 0;
      arr.forEach(([uid, u], i) => { if (u[field] !== prev) { pos = i + 1; prev = u[field]; } m.set(uid, pos); });
      return { map: m, count: arr.length };
    };
    const s = { users, recvRank: rank('recv'), sentRank: rank('sent'), totalMerit, txCount: d.recs.length };
    statsCache = { d, n: d.recs.length, s };
    return s;
  }

  function userStats(d, uid) {
    const s = buildStats(d);
    const u = s.users.get(uid);
    return {
      recv: u ? u.recv : 0, recvTx: u ? u.recvTx : 0, sent: u ? u.sent : 0, sentTx: u ? u.sentTx : 0,
      recvP: u ? u.recvP : 0, sentP: u ? u.sentP : 0,
      senders: u ? u.from.size : 0, receivers: u ? u.to.size : 0,
      firstRecv: u ? u.firstRecv : 0, lastRecv: u ? u.lastRecv : 0, lastSent: u ? u.lastSent : 0,
      recvRank: s.recvRank.map.get(uid) || 0, recvRankOf: s.recvRank.count,
      sentRank: s.sentRank.map.get(uid) || 0, sentRankOf: s.sentRank.count,
    };
  }

  /** Forum rule: every 2 merit received gives 1 sMerit. */
  const smeritOf = (recv) => Math.floor(recv / 2);
  /** % of the sMerit earned in the local board that the user sent back to the local board. */
  function sentPct(st) {
    const sm = smeritOf(st.recv);
    if (!sm) return st.sent ? '>100%' : '0%';
    const p = (st.sent / sm) * 100;
    return `${p >= 10 || p === 0 ? Math.round(p) : p.toFixed(1)}%`;
  }

  // ------------------------------------------------------------------ UI: styles
  GM_addStyle(`
    .lbm-side{margin:3px 0 2px;padding:2px 4px;border-left:3px solid #e8a33d;background:rgba(232,163,61,.10);line-height:1.35;cursor:help}
    .lbm-side .lbm-title{font-weight:bold}
    .lbm-in{color:#1a7f37;font-weight:bold}
    .lbm-out{color:#b35900;font-weight:bold}
    .lbm-sm{color:#1f5fa8;font-weight:bold}
    .lbm-pct{color:#6a3d9a;font-weight:bold}
    .lbm-muted{color:#888}
    .lbm-row td{vertical-align:top}
    .lbm-meritbox{margin:0 0 8px;padding:6px 10px;border:1px solid #e8a33d;border-left-width:4px;font-size:13px;cursor:help}
    .lbm-link{cursor:pointer;text-decoration:underline}
    #lbm-pill{position:fixed;right:12px;bottom:12px;z-index:99999;background:#1f2a3a;color:#fff;font:12px/1.4 Verdana,sans-serif;
      padding:6px 10px;border-radius:14px;box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer;max-width:360px}
    #lbm-pill.lbm-err{background:#8b1d1d}
    #lbm-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:100000;display:flex;align-items:center;justify-content:center}
    #lbm-modal{background:#fff;color:#000;font:13px Verdana,sans-serif;padding:16px 18px;border-radius:6px;width:440px;max-width:94vw;box-shadow:0 4px 24px rgba(0,0,0,.4)}
    #lbm-modal h3{margin:0 0 10px;font-size:15px}
    #lbm-modal label{display:block;margin:8px 0 3px;font-weight:bold}
    #lbm-modal select,#lbm-modal input[type=number]{width:100%;box-sizing:border-box;padding:3px}
    #lbm-modal .lbm-inline{font-weight:normal;display:flex;gap:6px;align-items:center}
    #lbm-modal .lbm-btns{margin-top:14px;display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
    #lbm-modal button{padding:4px 10px;cursor:pointer}
    #lbm-modal .lbm-info{margin-top:10px;font-size:11px;color:#555}
  `);

  // ------------------------------------------------------------------ UI: status pill
  let pillTimer = null;
  function pill(text, { error = false, sticky = false } = {}) {
    if (isTest) { console.log('[pill]', text); return; }
    let el = document.getElementById('lbm-pill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lbm-pill';
      el.title = 'MeritScope — Click to open settings';
      el.addEventListener('click', openSettings);
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('lbm-err', error);
    clearTimeout(pillTimer);
    if (!sticky) pillTimer = setTimeout(() => el.remove(), error ? 15000 : 5000);
  }

  // ------------------------------------------------------------------ UI: render
  function tooltip(st) {
    const date = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '-');
    const span = st.firstRecv ? ` (${date(st.firstRecv)} to ${date(st.lastRecv)})` : '';
    return [
      `MeritScope — ${cfg.boardName}${cfg.childBoards ? ' (+ child boards)' : ''}`,
      '',
      `Merit Received:   ${fmt(st.recv)} (${fmt(st.recvTx)} transfers from ${fmt(st.senders)} members)`,
      `sMerit Generated: ${fmt(smeritOf(st.recv))} (1 sMerit per 2 Merit received)`,
      st.recvRank ? `Earner Rank:      #${fmt(st.recvRank)} of ${fmt(st.recvRankOf)}${span}` : '',
      '',
      `Merit Sent:       ${fmt(st.sent)} (${fmt(st.sentTx)} transfers to ${fmt(st.receivers)} members)`,
      `Return Rate:      ${sentPct(st)} of local sMerit sent back to board`,
      st.sentRank ? `Sender Rank:      #${fmt(st.sentRank)} of ${fmt(st.sentRankOf)}` : '',
      '',
      `${cfg.periodDays}-Day Activity:  ${fmt(st.recvP)} received · ${fmt(st.sentP)} sent`,
    ].filter((x, i, a) => x !== '' || (i > 0 && a[i - 1] !== '')).join('\n');
  }

  const uidFromHref = (href) => {
    const m = /[?;&]u=(\d+)/.exec(href || '');
    return m ? Number(m[1]) : 0;
  };

  function findMeritTextNode(root) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) if (/Merit:\s*-?[\d,]+/.test(n.nodeValue)) return n;
    return null;
  }

  function renderPosts(d) {
    document.querySelectorAll('.lbm-side').forEach((e) => e.remove());
    if (!cfg.showInPosts) return;
    document.querySelectorAll('td.poster_info').forEach((td) => {
      const a = td.querySelector('a[href*="action=profile;u="]');
      const uid = a ? uidFromHref(a.getAttribute('href')) : 0;
      if (!uid) return; // guests
      const box = document.createElement('div');
      box.className = 'lbm-side smalltext';
      if (!d || !d.complete) {
        box.innerHTML = `<span class="lbm-title">${esc(shortBoard())} Board Merit</span> <span class="lbm-muted">syncing…</span>`;
      } else {
        const st = userStats(d, uid);
        box.innerHTML = `<span class="lbm-title">${esc(shortBoard())} Board Merit</span><br>`
          + `Received: <span class="lbm-in">${fmt(st.recv)}</span> · sMerit: <span class="lbm-sm">${fmt(smeritOf(st.recv))}</span><br>`
          + `Sent: <span class="lbm-out">${fmt(st.sent)}</span> <span class="lbm-pct">(${sentPct(st)})</span>`;
        box.title = tooltip(st);
      }
      const node = findMeritTextNode(td);
      if (node) {
        let anchor = node;
        if (node.nextSibling && node.nextSibling.nodeName === 'BR') anchor = node.nextSibling;
        anchor.parentNode.insertBefore(box, anchor.nextSibling);
      } else {
        (td.querySelector('.smalltext') || td).appendChild(box);
      }
    });
  }

  function isProfilePage() {
    const h = location.href;
    return /[?;&]action=profile/.test(h) && !/[;&]sa=(?!summary)/.test(h);
  }

  function profileUid(d) {
    let uid = uidFromHref(location.href);
    if (uid) return uid;
    const a = document.querySelector('a[href*="sa=showPosts"][href*="u="]');
    if (a) uid = uidFromHref(a.getAttribute('href'));
    if (uid) return uid;
    // fallback: match "Name:" row against cached names
    const nameTd = [...document.querySelectorAll('td')].find((td) => td.textContent.trim() === 'Name:');
    const name = nameTd && nameTd.nextElementSibling ? nameTd.nextElementSibling.textContent.trim() : '';
    if (name && d) for (const [k, v] of Object.entries(d.names)) if (v === name) return Number(k);
    return 0;
  }

  function renderProfile(d) {
    document.querySelectorAll('.lbm-row').forEach((e) => e.remove());
    if (!cfg.showOnProfile || !isProfilePage()) return;
    const meritTd = [...document.querySelectorAll('td')].find((td) => /^Merit:$/.test(td.textContent.trim()));
    if (!meritTd) return;
    const tr = meritTd.parentElement;
    const uid = profileUid(d);
    if (!uid) return;

    const rows = [];
    const label = esc(cfg.boardName || `Board ${cfg.boardId}`);
    if (!d || !d.complete) {
      const pct = d && d.total ? Math.min(99, Math.floor((d.recs.length / d.total) * 100)) : 0;
      rows.push([`MeritScope:`, `<span class="lbm-muted">${label} — syncing merit history… ${pct}%</span>`]);
    } else {
      const st = userStats(d, uid);
      rows.push([`Local Merit Received:`,
        `<span class="lbm-in">${fmt(st.recv)}</span> in ${label}`
        + ` <span class="lbm-muted">(${fmt(st.recvTx)} transfers from ${fmt(st.senders)} members`
        + `${st.recvRank ? `, Rank #${fmt(st.recvRank)} of ${fmt(st.recvRankOf)}` : ''})</span>`]);
      rows.push([`Local sMerit Generated:`,
        `<span class="lbm-sm">${fmt(smeritOf(st.recv))}</span>`
        + ` <span class="lbm-muted">(50% of local merit received)</span>`]);
      rows.push([`Local Merit Sent:`,
        `<span class="lbm-out">${fmt(st.sent)}</span> to ${label}`
        + ` <span class="lbm-muted">(${fmt(st.sentTx)} transfers to ${fmt(st.receivers)} members`
        + `${st.sentRank ? `, Rank #${fmt(st.sentRank)} of ${fmt(st.sentRankOf)}` : ''} · </span>`
        + `<span class="lbm-pct">${sentPct(st)} return rate</span><span class="lbm-muted">)</span>`]);
      rows.push([`${cfg.periodDays}-Day Local Activity:`,
        `Received <span class="lbm-in">${fmt(st.recvP)}</span> · Sent <span class="lbm-out">${fmt(st.sentP)}</span>`
        + ` <span class="lbm-muted">— MeritScope via Ninjastic · Updated ${ago(d.updatedAt)} ·</span>`
        + ` <span class="lbm-link lbm-open-settings">Settings</span>`]);
    }
    let after = tr;
    rows.forEach(([k, v]) => {
      const r = document.createElement('tr');
      r.className = 'lbm-row';
      r.innerHTML = `<td><b>${k}</b></td><td>${v}</td>`;
      after.parentNode.insertBefore(r, after.nextSibling);
      after = r;
    });
    document.querySelectorAll('.lbm-open-settings').forEach((e) => e.addEventListener('click', openSettings));
  }

  /** The forum's own merit page (index.php?action=merit;u=UID) gets a summary box on top. */
  function renderMeritPage(d) {
    document.querySelectorAll('.lbm-meritbox').forEach((e) => e.remove());
    if (!cfg.showOnProfile || !/[?;&]action=merit/.test(location.href)) return;
    const uid = uidFromHref(location.href);
    const area = document.getElementById('bodyarea');
    if (!uid || !area) return;
    const box = document.createElement('div');
    box.className = 'lbm-meritbox windowbg';
    const label = esc(cfg.boardName || `Board ${cfg.boardId}`);
    if (!d || !d.complete) {
      box.innerHTML = `<b>MeritScope (${label}):</b> <span class="lbm-muted">syncing merit history…</span>`;
    } else {
      const st = userStats(d, uid);
      box.innerHTML = `<b>MeritScope (${label}):</b> `
        + `Received <span class="lbm-in">${fmt(st.recv)}</span> (${fmt(st.recvTx)} transfers, ${fmt(st.senders)} members) · `
        + `sMerit Generated <span class="lbm-sm">${fmt(smeritOf(st.recv))}</span> · `
        + `Sent <span class="lbm-out">${fmt(st.sent)}</span> <span class="lbm-pct">(${sentPct(st)} return rate)</span> (${fmt(st.sentTx)} transfers, ${fmt(st.receivers)} members) · `
        + `${cfg.periodDays}-Day: +${fmt(st.recvP)} / -${fmt(st.sentP)}`;
      box.title = tooltip(st);
    }
    area.insertBefore(box, area.firstChild);
  }

  function render(d) {
    if (isTest || !cfg.boardId) return;
    statsCache = null;
    try { renderPosts(d); } catch (e) { console.error('[LocalMerit] posts', e); }
    try { renderProfile(d); } catch (e) { console.error('[LocalMerit] profile', e); }
    try { renderMeritPage(d); } catch (e) { console.error('[LocalMerit] merit page', e); }
  }

  // ------------------------------------------------------------------ sync driver
  let syncing = false;
  async function runSync({ force = false, rebuild = false } = {}) {
    if (!cfg.boardId || syncing) return null;
    if (rebuild) GM_deleteValue(dataKey());
    let d = loadData();
    const stale = Date.now() - d.updatedAt > cfg.refreshHours * 3600e3;
    if (d.complete && !stale && !force) return d;
    if (!tryLock()) {
      pill('MeritScope: another tab is syncing data…');
      return d;
    }
    syncing = true;
    const name = shortBoard();
    try {
      if (!d.complete) {
        pill(`MeritScope: syncing ${name} merit history…`, { sticky: true });
        await syncOlder(d, (dd) => {
          const pct = dd.total ? Math.min(99, Math.floor((dd.recs.length / dd.total) * 100)) : 0;
          pill(`MeritScope: ${name} — ${fmt(dd.recs.length)} / ${fmt(dd.total)} transfers (${pct}%)`, { sticky: true });
        });
      }
      const added = await syncNewer(d, (dd, n) => pill(`MeritScope: checking new ${name} transfers… ${n}`, { sticky: true }));
      saveData(d);
      pill(`MeritScope: ${name} up to date (${fmt(d.recs.length)} transfers${added ? `, +${added} new` : ''})`);
      render(d);
      return d;
    } catch (e) {
      console.error('[MeritScope]', e);
      saveData(d); // keep checkpoint
      pill(`MeritScope error: ${e.message}. Will resume on next page load (or click to retry).`, { error: true });
      return d;
    } finally {
      unlock();
      syncing = false;
    }
  }

  // ------------------------------------------------------------------ settings modal
  async function openSettings() {
    if (document.getElementById('lbm-modal-bg')) return;
    const bg = document.createElement('div');
    bg.id = 'lbm-modal-bg';
    bg.innerHTML = `<div id="lbm-modal"><h3>MeritScope — Settings</h3><div>Loading board directory…</div></div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => { if (e.target === bg) bg.remove(); });

    const boards = await fetchBoards();
    const d = cfg.boardId ? loadData() : null;
    const opts = boards.map((b) => `<option value="${b.id}" ${b.id === cfg.boardId ? 'selected' : ''}>`
      + `${'\u00A0\u00A0\u00A0'.repeat(b.depth)}${esc(b.name)} (${b.id})</option>`).join('');
    const info = d ? (d.complete
      ? `Cached: ${fmt(d.recs.length)} merit transfers · Updated ${ago(d.updatedAt)}.`
      : `Partial sync: ${fmt(d.recs.length)} / ${fmt(d.total)} transfers (will resume automatically).`) : 'No board selected yet.';

    bg.querySelector('#lbm-modal').innerHTML = `
      <h3>MeritScope — Settings</h3>
      <label>Target Local Board</label>
      <select id="lbm-board"><option value="0">— Select a board —</option>${opts}</select>
      <label>Custom Board ID (optional)</label>
      <input id="lbm-custom" type="number" min="1" placeholder="e.g. 89 (from index.php?board=89.0)">
      <label class="lbm-inline"><input id="lbm-child" type="checkbox" ${cfg.childBoards ? 'checked' : ''}> Include child boards</label>
      <label>Auto-sync interval (hours)</label>
      <input id="lbm-refresh" type="number" min="0.25" step="0.25" value="${cfg.refreshHours}">
      <label>Recent activity window (days)</label>
      <input id="lbm-period" type="number" min="1" value="${cfg.periodDays}">
      <label class="lbm-inline"><input id="lbm-posts" type="checkbox" ${cfg.showInPosts ? 'checked' : ''}> Display in post sidebars</label>
      <label class="lbm-inline"><input id="lbm-prof" type="checkbox" ${cfg.showOnProfile ? 'checked' : ''}> Display on user profiles &amp; merit pages</label>
      <div class="lbm-info">${esc(info)}<br>Data source: api.ninjastic.space (full merit archive since Jan 2018).</div>
      <div class="lbm-btns">
        <button id="lbm-rebuild" title="Clear cached data and re-sync from scratch">Rebuild Cache</button>
        <button id="lbm-update">Sync Now</button>
        <button id="lbm-cancel">Close</button>
        <button id="lbm-save"><b>Save</b></button>
      </div>`;

    const $ = (s) => bg.querySelector(s);
    const apply = () => {
      const custom = Number($('#lbm-custom').value) || 0;
      const id = custom || Number($('#lbm-board').value) || 0;
      if (!id) { alert('Please choose a board.'); return false; }
      const b = boards.find((x) => x.id === id);
      cfg.boardId = id;
      cfg.boardName = b ? b.name : `Board ${id}`;
      cfg.childBoards = $('#lbm-child').checked;
      cfg.refreshHours = Math.max(0.25, Number($('#lbm-refresh').value) || 3);
      cfg.periodDays = Math.max(1, Number($('#lbm-period').value) || 30);
      cfg.showInPosts = $('#lbm-posts').checked;
      cfg.showOnProfile = $('#lbm-prof').checked;
      saveCfg();
      return true;
    };
    $('#lbm-cancel').onclick = () => bg.remove();
    $('#lbm-save').onclick = () => { if (apply()) { bg.remove(); render(loadData()); runSync(); } };
    $('#lbm-update').onclick = () => { if (apply()) { bg.remove(); runSync({ force: true }); } };
    $('#lbm-rebuild').onclick = () => {
      if (apply() && confirm('Delete the cached data for this board and download everything again?')) {
        bg.remove(); render(null); runSync({ force: true, rebuild: true });
      }
    };
  }

  // ------------------------------------------------------------------ boot
  if (isTest) {
    Object.assign(globalThis.__LBM_TEST__, { cfg, loadData, saveData, emptyData, syncOlder, syncNewer, userStats, buildStats, runSync });
    return;
  }

  GM_registerMenuCommand('MeritScope: Settings', openSettings);
  GM_registerMenuCommand('MeritScope: Sync Now', () => runSync({ force: true }));
  GM_registerMenuCommand('MeritScope: Rebuild Cache', () => {
    if (confirm('Clear cached data for this board and re-sync from scratch?')) runSync({ force: true, rebuild: true });
  });

  if (!cfg.boardId) {
    pill('MeritScope: click here to select your local board', { sticky: true });
    return;
  }

  const initial = loadData();
  render(initial);
  runSync();

  // Another tab finished downloading -> refresh this tab's display
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(dataKey(), (key, oldV, newV, remote) => {
      if (remote && newV && newV.complete && !syncing) render(newV);
    });
  }
})();
