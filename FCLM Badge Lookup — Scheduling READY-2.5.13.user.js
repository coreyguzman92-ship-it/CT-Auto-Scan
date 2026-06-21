// ==UserScript==
// @name         FCLM Badge Lookup — Scheduling READY
// @namespace    hou3-tools
// @version      2.5.13
// @description  Scan READY lists on scheduling → badge lookup via FCLM top-right search
// @match        https://scheduling.amazon.com/*
// @match        https://fclm-portal.amazon.com/*
// @match        https://monopoly.corp.amazon.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// ==/UserScript==
/* eslint-disable */

(async function () {
  'use strict';

  const STORAGE_KEY = 'fclm_badge_state';
  const WAREHOUSE   = 'HOU3';
  const LOGIN_RE    = /^[a-z][a-z0-9]{2,11}$/;

  // ── Persistence ──────────────────────────────────────────────────────────────
  function loadState() {
    try { return JSON.parse(GM_getValue(STORAGE_KEY, '{}')); }
    catch { return {}; }
  }
  function saveState(s) { GM_setValue(STORAGE_KEY, JSON.stringify(s)); }

  // ── Shared utilities ─────────────────────────────────────────────────────────
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function waitFor(fn, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const found = fn();
      if (found) return resolve(found);
      const obs = new MutationObserver(() => {
        const el = fn();
        if (el) { obs.disconnect(); resolve(el); }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); reject(new Error('waitFor timeout')); }, timeout);
    });
  }

  function byText(tag, text) {
    return Array.from(document.querySelectorAll(tag))
      .find(el => el.textContent.trim().toLowerCase().includes(text.toLowerCase()));
  }

  // Set a React-controlled input value
  function setReactInput(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input',  { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Intercept fetch to capture associate list from API response
  function installSchedulingSpy(onCapture) {
    let armed = false;
    const orig = window.fetch.bind(window);
    window.fetch = async function (input, init = {}) {
      const url    = typeof input === 'string' ? input : input.url;
      const method = (init.method || 'GET').toUpperCase();
      const result = await orig(input, init);
      if (armed && method === 'GET') {
        const lower = url.toLowerCase();
        if (lower.includes('accepted') || lower.includes('associate')) {
          try {
            const json = JSON.parse(await result.clone().text());
            const arr  = Array.isArray(json) ? json
              : json.data ?? json.associates ?? json.acceptedAssociates ?? json.results ?? null;
            if (Array.isArray(arr) && arr.length > 0 &&
                (arr[0].login || arr[0].employeeLogin || arr[0].alias)) {
              armed = false;
              onCapture(arr);
            }
          } catch (_) {}
        }
      }
      return result;
    };
    return () => { armed = true; };
  }

  // Parse an associate table into [{name, login, id}]
  function parseTable(table) {
    const headerCells = Array.from(
      table.querySelectorAll('thead th, tr:first-child th, tr:first-child td')
    ).map(h => h.textContent.trim().toLowerCase());

    const nameIdx  = headerCells.findIndex(h => h.includes('name'));
    const loginIdx = headerCells.findIndex(h => h.includes('login'));
    const idIdx    = headerCells.findIndex(h => h === 'employee id' || h.includes('employee id'));

    const dataRows = Array.from(table.querySelectorAll('tbody tr, tr')).filter(r => {
      const cells = r.querySelectorAll('td');
      return cells.length >= 2 && !r.querySelector('th');
    });

    const results = [];
    for (const row of dataRows) {
      const cells = Array.from(row.querySelectorAll('td')).map(c => c.textContent.trim());
      if (cells.length < 2) continue;
      const name  = cells[nameIdx  >= 0 ? nameIdx  : 0] ?? '';
      const login = cells[loginIdx >= 0 ? loginIdx : 1] ?? '';
      const id    = cells[idIdx    >= 0 ? idIdx    : 2] ?? '';
      if (login && !/employee\s*login/i.test(login)) results.push({ name, login, id });
    }
    return results;
  }

  // Open headcount modal, click the Accepted tab, read the now-visible table.
  async function scrapeViaDOM(log, armSpy, countLink) {
    if (typeof armSpy === 'function') armSpy();

    log(`Clicking: "${countLink.textContent.trim().slice(0,50)}" — waiting…`, '#ffd54f');
    countLink.click();
    await sleep(2500);

    // ── Diagnostic snapshot ───────────────────────────────────────────────────
    const _diag = () => {
      const tabs  = document.querySelectorAll('[role="tab"]');
      const tbls  = document.querySelectorAll('table');
      log(`DOM: ${tabs.length} role=tab · ${tbls.length} table(s)`, '#b0bec5');
      if (tabs.length) {
        log(`Tabs: ${Array.from(tabs).map(t=>'"'+t.textContent.trim().slice(0,25)+'"').join(', ')}`, '#b0bec5');
      }
    };
    _diag();

    // ── Find the "Accepted" tab element ──────────────────────────────────────
    // Key: query button/a SEPARATELY from li so we get the inner clickable
    // element (which carries ng-click) rather than the li wrapper.
    function findAcceptedTab() {
      const isAcc = t => /^accepted\b/i.test(t.trim());

      // 1. role=tab
      for (const el of document.querySelectorAll('[role="tab"]'))
        if (isAcc(el.textContent)) return el;

      // 2. <button> or <a> directly (has ng-click handler)
      for (const el of document.querySelectorAll('button, a'))
        if (isAcc(el.textContent)) return el;

      // 3. class-based tab elements (not li wrappers)
      for (const el of document.querySelectorAll('[class*="tab"],[class*="Tab"]')) {
        if (el.tagName === 'LI') continue; // skip li wrappers here
        if (isAcc(el.textContent) && el.childElementCount <= 2) return el;
      }

      // 4. <li> wrappers — return inner a/button if present
      for (const el of document.querySelectorAll('li')) {
        if (!isAcc(el.textContent)) continue;
        const inner = el.querySelector('a, button');
        return inner ?? el;
      }

      // 5. Leaf node walk-up
      for (const el of document.querySelectorAll('*')) {
        if (el.childElementCount !== 0) continue;
        if (!isAcc(el.textContent)) continue;
        return el.closest('[role="tab"],button,a') ?? el.parentElement ?? el;
      }
      return null;
    }

    let acceptedTab = null;
    for (let attempt = 0; attempt < 4 && !acceptedTab; attempt++) {
      if (attempt > 0) await sleep(1000);
      acceptedTab = findAcceptedTab();
    }

    if (!acceptedTab) {
      log('❌ Accepted tab element not found — check diagnostic above', '#ff5252');
      return null;
    }

    // ── Click the Accepted tab ─────────────────────────────────────────────────
    log(`Clicking tab: "${acceptedTab.textContent.trim().slice(0,40)}"`, '#ffd54f');
    ['mousedown','mouseup','click'].forEach(ev =>
      acceptedTab.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true }))
    );
    await sleep(3000); // wait for AngularJS $digest to re-render

    // ── Find the NOW-VISIBLE table ─────────────────────────────────────────────
    // AngularJS hides other tabs with ng-hide (display:none).
    // We walk up each table's ancestors to confirm it's not hidden.
    function isElVisible(el) {
      let node = el;
      while (node && node !== document.documentElement) {
        const cs = window.getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        if (node.getAttribute('aria-hidden') === 'true')         return false;
        if (node.hasAttribute('hidden'))                         return false;
        node = node.parentElement;
      }
      return true;
    }

    function findVisibleTable() {
      const all = Array.from(document.querySelectorAll('table'));
      log(`Tables on page: ${all.length} total, checking visibility…`, '#b0bec5');

      const visible = all.filter(t => {
        if (!isElVisible(t)) return false;
        if (t.querySelectorAll('tr').length < 2) return false;
        return true;
      });
      log(`Visible tables with rows: ${visible.length}`, '#b0bec5');

      // Prefer table with employee/login header text
      return visible.find(t => /employee|login/i.test(t.textContent.slice(0,400)))
        ?? visible.sort((a,b) => b.querySelectorAll('tr').length - a.querySelectorAll('tr').length)[0]
        ?? null;
    }

    let table = findVisibleTable();
    if (!table) {
      await sleep(2000);
      table = findVisibleTable();
    }
    if (!table) {
      log('❌ No visible table found after clicking Accepted tab', '#ff5252');
      return null;
    }

    const associates = parseTable(table);
    if (!associates.length) {
      log('❌ Table visible but 0 rows parsed', '#ff5252');
      return null;
    }
    if (associates.length > 60) {
      log(`⚠️ ${associates.length} rows — may still be Eligible list`, '#ffab40');
    }

    const loadMore = byText('button','load more') ?? byText('button','show all') ?? byText('a','next');
    if (loadMore) {
      log(`${associates.length} rows — loading more…`, '#90caf9');
      loadMore.click();
      await sleep(1500);
      associates.push(...parseTable(table).slice(associates.length));
    }

    log(`✅ ${associates.length} accepted associates captured`, '#a5d6a7');
    return associates;
  }

  // ── Shared panel UI ───────────────────────────────────────────────────────────
  // Keyframe animation injected separately (can't go in inline styles)
  GM_addStyle(`
    @keyframes blp-pulse { 0%,100%{opacity:1} 50%{opacity:.3} }
    .blp-dot-anim { animation: blp-pulse 1.2s ease-in-out infinite !important; }
  `);

  // All panel styles are set as inline styles so host-page CSS cannot override them.
  const _CSS = {
    panel:   'all:initial;box-sizing:border-box;display:block !important;position:fixed !important;top:72px;right:14px;z-index:2147483647 !important;width:320px;background:#fff !important;border:2px solid #232f3e !important;border-radius:8px;padding:12px 14px;font:13px/1.5 "Segoe UI",Arial,sans-serif !important;color:#222 !important;box-shadow:0 4px 16px rgba(0,0,0,.30);user-select:none;',
    h3:      'all:initial;box-sizing:border-box;display:flex !important;justify-content:space-between;align-items:center;margin:0 0 6px;font-size:14px !important;font-weight:700 !important;color:#232f3e !important;cursor:move;',
    toggle:  'cursor:pointer;font-size:15px;color:#888;user-select:none;',
    body:    'display:block;max-height:75vh;overflow-y:auto;overflow-x:hidden;',
    status:  'display:block;font-size:12px;color:#555;margin:4px 0 6px;min-height:16px;word-break:break-word;',
    progress:'display:block;font-size:11px;color:#888;margin-bottom:6px;',
    btns:    'display:block;',
    listArea:'display:block;margin:4px 0 6px;',
    textarea:'display:block;width:100%;height:120px;font:12px/1.4 monospace;border:1px solid #ccc;border-radius:4px;padding:5px;box-sizing:border-box;resize:vertical;color:#222;background:#fafafa;',
    grabBtn: 'display:none;width:100%;margin:4px 0;padding:6px 0;background:#00695c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:13px;font-weight:600;',
  };

  function _btn(el, sec = false) {
    el.style.cssText = `display:block;width:100%;margin:4px 0;padding:6px 0;background:${sec?'#e0e0e0':'#232f3e'};color:${sec?'#333':'#fff'};border:none;border-radius:4px;cursor:pointer;font-size:13px;font-weight:${sec?400:600};`;
    el.onmouseenter = () => { el.style.background = sec ? '#ccc' : '#37495c'; };
    el.onmouseleave = () => { el.style.background = sec ? '#e0e0e0' : '#232f3e'; };
  }

  function makePanel() {
    if (document.getElementById('blp-panel')) return;

    const el = document.createElement('div');
    el.id = 'blp-panel';
    el.setAttribute('style', _CSS.panel);

    const h3 = document.createElement('h3');
    h3.setAttribute('style', _CSS.h3);
    h3.innerHTML = '🏷️ Badge Lookup ';
    const tog = document.createElement('span');
    tog.id = 'blp-toggle'; tog.textContent = '▼'; tog.setAttribute('style', _CSS.toggle);
    h3.appendChild(tog);

    const body = document.createElement('div');
    body.id = 'blp-body'; body.setAttribute('style', _CSS.body);

    const status = document.createElement('div');
    status.id = 'blp-status'; status.className = 'blp-status';
    status.setAttribute('style', _CSS.status);

    const prog = document.createElement('div');
    prog.id = 'blp-progress'; prog.setAttribute('style', _CSS.progress);

    const btns = document.createElement('div');
    btns.id = 'blp-btns'; btns.setAttribute('style', _CSS.btns);

    const listArea = document.createElement('div');
    listArea.id = 'blp-list-area'; listArea.setAttribute('style', _CSS.listArea);

    const grabBtn = document.createElement('button');
    grabBtn.id = 'blp-scan-grab';
    grabBtn.textContent = '⬇ Grab & Filter (Primary − Exclusion)';
    grabBtn.setAttribute('style', _CSS.grabBtn);

    const ta = document.createElement('textarea');
    ta.id = 'blp-out'; ta.readOnly = true;
    ta.placeholder = 'Results appear here…'; ta.setAttribute('style', _CSS.textarea);

    const extraArea = document.createElement('div');
    extraArea.id = 'blp-extra-area';
    extraArea.setAttribute('style', 'display:block;margin:4px 0;');

    const learningArea = document.createElement('div');
    learningArea.id = 'blp-learning-area';
    learningArea.setAttribute('style', 'display:block;margin:4px 0;');

    const schedArea = document.createElement('div');
    schedArea.id = 'blp-sched-area';
    schedArea.setAttribute('style', 'display:block;margin:4px 0;');

    body.append(status, prog, btns, listArea, grabBtn, ta, extraArea, learningArea, schedArea);
    el.append(h3, body);

    // Append to <html> so body transforms/overflow:hidden can't clip the panel
    document.documentElement.appendChild(el);

    // ── Restore saved position ────────────────────────────────────────────────
    const _POS_KEY = 'blp_panel_pos';
    (function restorePos() {
      try {
        const p = JSON.parse(GM_getValue(_POS_KEY, 'null'));
        if (p && typeof p.top === 'number' && typeof p.left === 'number') {
          el.style.top   = p.top  + 'px';
          el.style.left  = p.left + 'px';
          el.style.right = 'auto';
        }
      } catch (_) {}
    })();

    // ── Drag to move ──────────────────────────────────────────────────────────
    h3.addEventListener('mousedown', function (e) {
      // Don't start drag when clicking the collapse toggle
      if (e.target === tog) return;
      e.preventDefault();
      const rect    = el.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;

      function onMove(e) {
        let newLeft = e.clientX - offsetX;
        let newTop  = e.clientY - offsetY;
        // Clamp inside viewport
        newLeft = Math.max(0, Math.min(newLeft, window.innerWidth  - el.offsetWidth));
        newTop  = Math.max(0, Math.min(newTop,  window.innerHeight - el.offsetHeight));
        el.style.left  = newLeft + 'px';
        el.style.top   = newTop  + 'px';
        el.style.right = 'auto';
      }

      function onUp(e) {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup',   onUp);
        // Persist position
        try {
          GM_setValue(_POS_KEY, JSON.stringify({
            top:  el.getBoundingClientRect().top,
            left: el.getBoundingClientRect().left,
          }));
        } catch (_) {}
      }

      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup',   onUp);
    });

    tog.onclick = () => {
      const b = document.getElementById('blp-body');
      b.style.display = b.style.display === 'none' ? 'block' : 'none';
    };
  }

  const $   = (id) => document.getElementById(id);
  const set = (id, html) => { const e = $(id); if (e) e.innerHTML   = html; };
  const txt = (id, t)    => { const e = $(id); if (e) e.textContent = t;    };

  function setStatus(m)   { set('blp-status',   m); }
  function setProgress(m) { txt('blp-progress', m); }
  function clearBtns()    { set('blp-btns',     ''); }

  function addBtn(label, onClick, cls = '') {
    const container = $('blp-btns');
    if (!container) return;
    const b = document.createElement('button');
    b.textContent = label;
    _btn(b, cls === 'blp-sec');
    b.onclick = onClick;
    container.appendChild(b);
  }

  function renderOutput(state) {
    const out = $('blp-out');
    if (!out) return;
    const logins  = state.logins  || [];
    const results = state.results || {};
    if (!logins.length) { out.value = ''; return; }
    out.value = logins.map(l => {
      if (results[l] && results[l] !== 'NOT_FOUND') return `${l}\t${results[l]}`;
      if (results[l] === 'NOT_FOUND')               return `${l}\tNOT FOUND`;
      return `${l}\t(pending)`;
    }).join('\n');
  }

  function doReset() { saveState({}); location.reload(); }

  // ══════════════════════════════════════════════════════════════════════════════
  //  SCHEDULING.AMAZON.COM — READY list scan (same approach as Grab READY List)
  // ══════════════════════════════════════════════════════════════════════════════
  if (location.hostname === 'scheduling.amazon.com') {
    await sleep(1800);
    initScheduling();

    // SPA keepalive: AngularJS routing wipes the DOM on navigation.
    // Re-inject the panel whenever it disappears.
    let _lastUrl = location.href;
    setInterval(() => {
      const urlChanged = location.href !== _lastUrl;
      const panelGone  = !document.getElementById('blp-panel');
      if (urlChanged || panelGone) {
        _lastUrl = location.href;
        if (panelGone) initScheduling();
      }
    }, 1500);
  }

  function initScheduling() {
    makePanel();
    setStatus('');
    const state = loadState();

    if (state.logins && state.logins.length) {
      setStatus(`<span class="blp-dot"></span>${state.logins.length} logins stored.`);
      renderOutput(state);
      addFCLMBtn();
    } else {
      setStatus('Scan for READY lists below, then grab logins.');
    }
    addBtn('\u{1F5D1}\uFE0F Clear All', doReset, 'blp-sec');
    renderScanUI();
    renderExtraLoginsInput();
  }

  function renderScanUI() {
    const listArea = $('blp-list-area');
    const grabBtn  = $('blp-scan-grab');
    if (!listArea || !grabBtn) return;

    const rowStates = [];
    let   apiAssociates = null;

    const armSpy = installSchedulingSpy(arr => {
      if (apiAssociates) return;
      const normalized = arr.map(a => ({
        name:  a.employeeName ?? a.name ?? '',
        login: a.employeeLogin ?? a.login ?? a.alias ?? '',
        id:    String(a.employeeId ?? a.id ?? ''),
      })).filter(a => a.login);
      if (normalized.length > 0) {
        apiAssociates = normalized;
        setStatus(`\u{1F441} API: ${normalized.length} associates captured`);
      }
    });

    // ── Scan button ────────────────────────────────────────────────────────────
    clearBtns();
    addBtn('\u{1F50D} Scan for READY / VET Lists', () => {
      listArea.innerHTML = '';
      grabBtn.style.display = 'none';
      rowStates.length = 0;
      apiAssociates = null;

      const typeCells = Array.from(document.querySelectorAll(
        'td, [class*="cell"], [class*="type"], [class*="status"], span, div'
      )).filter(el => el.childElementCount === 0 && /^(READY|VET)$/.test(el.textContent.trim()));

      if (!typeCells.length) {
        setStatus('\u274C No READY or VET opportunities found on this page.');
        return;
      }

      const readyCount = typeCells.filter(c => c.textContent.trim() === 'READY').length;
      const vetCount   = typeCells.filter(c => c.textContent.trim() === 'VET').length;
      setStatus(`Found ${readyCount} READY, ${vetCount} VET \u2014 tag each as Primary or Exclusion:`);

      typeCells.forEach((cell, idx) => {
        const listType  = cell.textContent.trim();
        const row       = cell.closest('tr, [class*="row"], [class*="opportunity"]') ?? cell.parentElement;
        const nameEl    = row.querySelector('[class*="name"], [class*="title"], td:first-child');
        const nameText  = (nameEl ? nameEl.textContent.trim() : '').slice(0, 60) || `Opportunity ${idx + 1}`;
        // Priority: prefer links that explicitly reference "accepted" —
        // avoids accidentally grabbing the Eligible link when both are in the same row.
        const _allLinks = Array.from(row.querySelectorAll(
          'a, button, [class*="link"], [class*="count"], [class*="head"], [class*="Head"]'
        ));
        const countLink =
          _allLinks.find(el => /\b\d+\s+accepted/i.test(el.textContent.trim()))            // "5 Accepted"
          ?? _allLinks.find(el => /^accepted(\s+list)?$/i.test(el.textContent.trim()))     // "Accepted" or "Accepted List"
          ?? _allLinks.find(el => /accepted/i.test(el.textContent.trim()))                 // any "accepted" mention
          ?? _allLinks.find(el => /\d+\/\d+/.test(el.textContent.trim()))                  // "5/10" format
          ?? _allLinks.find(el => /view\s*(list)?/i.test(el.textContent.trim()))           // "View" / "View List"
          ?? _allLinks.find(el => /^\d+$/.test(el.textContent.trim()) && +el.textContent.trim() > 0 && +el.textContent.trim() < 500);  // standalone number
        const countText = countLink ? countLink.textContent.trim() : '(no count link)';

        const state = { countLink, nameText, listType, role: null };
        rowStates.push(state);

        const rowDiv  = document.createElement('div');
        rowDiv.className = 'blp-row';
        const nameDiv = document.createElement('div');
        nameDiv.className = 'blp-rname';
        const typeClass = listType === 'VET' ? 'blp-type-vet' : 'blp-type-ready';
        nameDiv.innerHTML = `${nameText} <span class="blp-type-badge ${typeClass}">${listType}</span> <span style="color:#888;font-size:10px">${countText}</span>`;
        if (!countLink) nameDiv.innerHTML += ` <span style="color:#c00;font-size:10px">[no link]</span>`;

        const bns = document.createElement('div');
        bns.className = 'blp-rbns';

        function makeRoleBtn(label, role) {
          const b = document.createElement('button');
          b.textContent = label;
          b.disabled = !countLink;
          b.style.cssText = 'display:inline-block;width:auto;margin:2px 3px 2px 0;padding:3px 8px;font-size:11px;font-weight:400;background:#f0f0f0;color:#333;border:1px solid #ccc;border-radius:3px;cursor:pointer;';
          b.onclick = () => {
            state.role = (state.role === role) ? null : role;
            [priBtn, excBtn].forEach(btn => {
              btn.style.background = '#f0f0f0';
              btn.style.color = '#333';
              btn.style.borderColor = '#ccc';
            });
            if (state.role === 'primary')   { priBtn.style.background = '#1b5e20'; priBtn.style.color = '#fff'; priBtn.style.borderColor = '#1b5e20'; }
            if (state.role === 'exclusion') { excBtn.style.background = '#b71c1c'; excBtn.style.color = '#fff'; excBtn.style.borderColor = '#b71c1c'; }
            updateGrabBtn();
          };
          return b;
        }

        const priBtn = makeRoleBtn('\u2705 Primary',   'primary');
        const excBtn = makeRoleBtn('\u{1F6AB} Exclusion', 'exclusion');
        bns.appendChild(priBtn);
        bns.appendChild(excBtn);
        rowDiv.appendChild(nameDiv);
        rowDiv.appendChild(bns);
        listArea.appendChild(rowDiv);
      });

      function updateGrabBtn() {
        const hasPri = rowStates.some(s => s.role === 'primary');
        const hasExc = rowStates.some(s => s.role === 'exclusion');
        grabBtn.style.display = hasPri ? 'block' : 'none';
        grabBtn.textContent   = (hasPri && hasExc)
          ? '\u2B07 Grab & Filter (Primary \u2212 Exclusion)'
          : '\u2B07 Grab Primary List';
      }

      grabBtn.onclick = async () => {
        grabBtn.disabled = true;
        setStatus('<span class="blp-dot"></span>Grabbing lists\u2026');

        async function grabList(s) {
          setStatus(`<span class="blp-dot"></span>Grabbing: ${s.nameText}\u2026`);
          apiAssociates = null;
          const scraped = await scrapeViaDOM(setStatus, armSpy, s.countLink);
          const result  = scraped ?? (apiAssociates?.length ? apiAssociates : null);
          if (!result) { setStatus(`\u274C No associates found for "${s.nameText}".`); return null; }
          setStatus(`\u2705 Got ${result.length} from "${s.nameText}"`);
          return result;
        }

        let primaryAssocs = [];
        for (const s of rowStates.filter(s => s.role === 'primary')) {
          const list = await grabList(s);
          if (list) primaryAssocs.push(...list);
        }
        const seen = new Set();
        primaryAssocs = primaryAssocs.filter(a => {
          const k = a.login.toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k); return true;
        });

        if (!primaryAssocs.length) {
          setStatus('\u274C Primary list(s) returned no associates.');
          grabBtn.disabled = false;
          return;
        }

        const excLogins = new Set();
        for (const s of rowStates.filter(s => s.role === 'exclusion')) {
          const list = await grabList(s);
          if (list) list.forEach(a => excLogins.add(a.login.toLowerCase()));
        }

        const final   = excLogins.size
          ? primaryAssocs.filter(a => !excLogins.has(a.login.toLowerCase()))
          : primaryAssocs;
        const removed = primaryAssocs.length - final.length;

        const state = loadState();
        const existing = new Set(state.logins || []);
        final.forEach(a => existing.add(a.login));
        state.logins  = [...existing];
        state.current = state.current || 0;
        state.results = state.results || {};
        state.active  = false;
        saveState(state);

        let msg = `\u2705 ${final.length} logins stored.`;
        if (removed > 0) msg += ` (${removed} excluded)`;
        setStatus(msg);
        renderOutput(state);
        clearBtns();
        addFCLMBtn();
        addBtn('\u{1F5D1}\uFE0F Clear All', doReset, 'blp-sec');
        grabBtn.disabled = false;
      };
    });
    addBtn('\u{1F5D1}\uFE0F Clear All', doReset, 'blp-sec');
  }

  function addFCLMBtn() {
    addBtn('\u{1F517} Open FCLM for Badge Lookup', () => {
      window.open(`https://fclm-portal.amazon.com/employee/timeDetails?warehouseId=${WAREHOUSE}`, '_blank');
    });
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  FCLM-PORTAL.AMAZON.COM — top-right search bar loop
  //  Flow: type login in top-right search → wait for employee page → extract badge
  // ══════════════════════════════════════════════════════════════════════════════
  if (location.hostname === 'fclm-portal.amazon.com') {
    await sleep(1200);
    initFCLM();
  }

  // In-memory pause flags — reset on page reload (kioskActive covers persistence)
  let _kioskPaused      = false;
  let _extraKioskPaused    = false;
  let _learningKioskPaused = false;

  // ══════════════════════════════════════════════════════════════════════════════
  //  MONOPOLY.CORP.AMAZON.COM/CT/KIOSK — badge scan entry loop
  //  Flow: paste each collected badge ID into the kiosk search bar and submit
  // ══════════════════════════════════════════════════════════════════════════════
  if (location.hostname === 'monopoly.corp.amazon.com') {
    await sleep(1500);
    initMonopoly();

    // ── Schedule polling: check every 30s if it's time to auto-start ─────────
    let _schedFired = false; // one-shot per page session
    setInterval(() => {
      const sched = GM_getValue(_SCHED_KEY, '');
      if (!sched || _schedFired) return;

      const now   = new Date();
      const nowHH = String(now.getHours()).padStart(2, '0');
      const nowMM = String(now.getMinutes()).padStart(2, '0');
      if (`${nowHH}:${nowMM}` !== sched) return;

      // Time matched — fire once
      _schedFired = true;
      GM_setValue(_SCHED_KEY, ''); // clear so it doesn't re-fire on next reload

      const s      = loadState();
      const badges = getBadgeList(s);
      if (!badges.length)  { setStatus('⏰ Schedule fired but no badges stored.', '#ffab40'); return; }
      if (s.kioskActive)   { setStatus('⏰ Schedule fired — kiosk already running.'); return; }

      setStatus(`⏰ Auto-start at ${sched} — scanning ${badges.length} badges…`, '#a5d6a7');
      s.kioskActive = true;
      saveState(s);
      _kioskPaused = false;
      clearBtns();
      addKioskPauseBtn(badges);
      runKioskLoop(badges, s.kioskCurrent || 0);
      renderScheduleSection(); // refresh UI to show "No schedule set"
    }, 30000);
    // Watchdog: Monopoly SPA can wipe panel content after init without a full reload.
    // Re-init whenever panel has no buttons and the kiosk loop is not actively scanning.
    setInterval(() => {
      if (!$('blp-panel')) { initMonopoly(); return; }
      const btns = $('blp-btns');
      const s    = loadState();
      if (btns && btns.children.length === 0 && !s.kioskActive) {
        const old = $('blp-panel');
        if (old) old.remove();
        initMonopoly();
      }
    }, 2000);
  }

  // Extract ordered, valid badge list from saved FCLM results
  function getBadgeList(s) {
    return (s.logins || [])
      .map(l => (s.results || {})[l])
      .filter(b => b && b !== 'NOT_FOUND');
  }

  function initMonopoly() {
    makePanel();
    // SPA navigation can remove child elements while keeping blp-panel — force rebuild if so
    if (!$('blp-btns') || !$('blp-status')) {
      const old = $('blp-panel');
      if (old) old.remove();
      makePanel();
    }
    setStatus('');
    setProgress('');
    // Hide textarea — not needed on kiosk page
    const ta = $('blp-out');
    if (ta) ta.style.display = 'none';

    const state  = loadState();
    const badges = getBadgeList(state);

    if (!badges.length) {
      setStatus('No badges stored. Complete FCLM lookup first.');
      renderExtraKioskSection();
      renderLearningKioskSection();
      renderScheduleSection();
      return;
    }

    const cur = state.kioskCurrent || 0;
    renderKioskProgress(cur, badges.length);

    if (cur >= badges.length) {
      setStatus(`✅ All ${badges.length} badges submitted.`);
      addBtn('🔄 Restart Scan', doKioskReset, 'blp-sec');
      renderExtraKioskSection();
      renderLearningKioskSection();
      renderScheduleSection();
      return;
    }

    if (state.kioskActive) {
      _kioskPaused = false;
      // Fix: set status immediately — don't wait for runKioskLoop to fire
      setStatus(`▶ Auto-running… badge ${cur + 1} of ${badges.length}`);
      clearBtns();
      addKioskPauseBtn(badges);
      setTimeout(() => runKioskLoop(badges, cur), 1000);
      renderExtraKioskSection();
      renderLearningKioskSection();
      renderScheduleSection();
      return;
    }

    // Idle — show start/resume button
    setStatus(`${badges.length} badges ready.${cur > 0 ? ` ${cur} already done.` : ''}`);
    addBtn(cur > 0 ? '▶️ Resume Kiosk Scan' : '▶️ Start Kiosk Scan', () => {
      const s = loadState();
      s.kioskActive = true;
      saveState(s);
      _kioskPaused = false;
      clearBtns();
      addKioskPauseBtn(badges);
      runKioskLoop(badges, s.kioskCurrent || 0);
    });
    if (cur > 0) addBtn('🔄 Restart from #1', doKioskReset, 'blp-sec');
    renderExtraKioskSection();
    renderLearningKioskSection();
    renderScheduleSection();
  }

  function renderKioskProgress(cur, total) {
    setProgress(`${cur} / ${total} scanned`);
  }

  function addKioskPauseBtn(badges) {
    addBtn('⏸️ Pause', () => {
      _kioskPaused = true;
      const s = loadState();
      s.kioskActive = false;
      saveState(s);
      clearBtns();
      setStatus('⏸ Paused.');
      addBtn('▶️ Resume', () => {
        const s2 = loadState();
        s2.kioskActive = true;
        saveState(s2);
        _kioskPaused = false;
        clearBtns();
        addKioskPauseBtn(getBadgeList(s2));
        runKioskLoop(getBadgeList(s2), s2.kioskCurrent || 0);
      });
      addBtn('🔄 Restart from #1', doKioskReset, 'blp-sec');
    });
  }

  // ── Schedule section (Monopoly page) ─────────────────────────────────────
  const _SCHED_KEY = 'blp_schedule_time';

  function renderScheduleSection() {
    const area = document.getElementById('blp-sched-area');
    if (!area) return;
    area.innerHTML = '';

    const scheduled = GM_getValue(_SCHED_KEY, '');

    const label = document.createElement('div');
    label.setAttribute('style', 'font-size:11px;font-weight:600;color:#555;margin:8px 0 4px;border-top:1px solid #ddd;padding-top:8px;');
    label.textContent = '⏰ Auto-Start Schedule';
    area.appendChild(label);

    const row = document.createElement('div');
    row.setAttribute('style', 'display:flex;gap:6px;align-items:center;margin-bottom:4px;');

    const timeInput = document.createElement('input');
    timeInput.type = 'time';
    timeInput.value = scheduled || '';
    timeInput.setAttribute('style', 'flex:1;padding:4px 6px;font-size:12px;border:1px solid #ccc;border-radius:4px;box-sizing:border-box;');

    const setBtn = document.createElement('button');
    setBtn.textContent = 'Set';
    setBtn.setAttribute('style', 'padding:4px 12px;background:#1565c0;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:600;');
    setBtn.onclick = () => {
      const val = timeInput.value;
      if (!val) return;
      GM_setValue(_SCHED_KEY, val);
      schedInfo.textContent = `Scheduled for ${val} — keep page open`;
      schedInfo.style.color = '#1565c0';
      clearBtn.style.display = 'inline-block';
    };

    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'Clear';
    clearBtn.setAttribute('style', 'padding:4px 10px;background:#c62828;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-weight:600;' + (scheduled ? '' : 'display:none;'));
    clearBtn.onclick = () => {
      GM_setValue(_SCHED_KEY, '');
      schedInfo.textContent = 'No schedule set';
      schedInfo.style.color = '#888';
      clearBtn.style.display = 'none';
      timeInput.value = '';
    };

    row.appendChild(timeInput);
    row.appendChild(setBtn);
    row.appendChild(clearBtn);
    area.appendChild(row);

    const schedInfo = document.createElement('div');
    schedInfo.setAttribute('style', 'font-size:11px;margin-top:2px;');
    if (scheduled) {
      schedInfo.textContent = `Scheduled for ${scheduled} — keep page open`;
      schedInfo.style.color = '#1565c0';
    } else {
      schedInfo.textContent = 'No schedule set';
      schedInfo.style.color = '#888';
    }
    area.appendChild(schedInfo);
  }

  function doKioskReset() {
    const s = loadState();
    s.kioskCurrent = 0;
    s.kioskActive  = false;
    saveState(s);
    location.reload();
  }

  function runKioskLoop(badges, idx) {
    if (_kioskPaused) return;

    if (idx >= badges.length) {
      const s = loadState();
      s.kioskActive = false;
      saveState(s);
      setStatus(`✅ All ${badges.length} badges submitted.`);
      renderKioskProgress(badges.length, badges.length);
      clearBtns();
      addBtn('🔄 Restart Scan', doKioskReset, 'blp-sec');
      return;
    }

    const badge = badges[idx];
    setStatus(`<span class="blp-dot"></span>Entering: <b>${badge}</b>`);
    renderKioskProgress(idx, badges.length);

    // Re-assert pause button on every iteration so it can't be lost
    clearBtns();
    addKioskPauseBtn(badges);

    const input = getKioskInput();
    if (!input) {
      setStatus('⚠️ Kiosk search bar not found.');
      clearBtns();
      addBtn('🔄 Retry', () => {
        clearBtns();
        addKioskPauseBtn(badges);
        setTimeout(() => runKioskLoop(badges, idx), 1000);
      });
      return;
    }

    // Step 1 — paste the badge ID into the input
    input.value = '';
    input.focus();
    setReactInput(input, badge);

    // Step 2 — press Enter after a short settle delay
    setTimeout(() => {
      const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown',  enterOpts));
      input.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
      input.dispatchEvent(new KeyboardEvent('keyup',    enterOpts));

      // Also try form-level submit in case the page listens there
      const form = input.closest('form');
      if (form) {
        try { form.requestSubmit(); } catch (_) {
          const btn = form.querySelector('button[type="submit"], input[type="submit"]');
          if (btn) btn.click(); else form.submit();
        }
      }

      // Step 3 — save progress, then wait for the kiosk to clear the input
      // before pasting the next badge.  Fallback: proceed after 3 s regardless.
      const s = loadState();
      s.kioskCurrent = idx + 1;
      saveState(s);
      setStatus(`<span class="blp-dot"></span>Waiting for kiosk… <b>${badge}</b>`);
      renderKioskProgress(idx + 1, badges.length);

      waitForKioskCycle(() => {
        setStatus(`✔ ${badge}`);
        if (!_kioskPaused) runKioskLoop(badges, idx + 1);
      });
    }, 400);
  }

  // Two-phase kiosk cycle detector.
  // Phase 1 — wait for the result page to appear (person photo + assignment text, up to 12 s).
  // Phase 2 — wait for the result page to clear (back to idle scan state, up to 12 s).
  // This replaces the old input-clearing check, which timed out before slow kiosk responses.
  function isKioskResultVisible() {
    return /associate assigned in \d|unable to provide assignment|no assignment available/i
      .test(document.body.innerText);
  }

  function waitForKioskCycle(onReady) {
    const STEP = 250;
    const PHASE_MAX = 48; // 48 × 250 ms = 12 s per phase

    function phase1(att) {  // wait for result to appear
      if (_kioskPaused) return;
      if (isKioskResultVisible() || att >= PHASE_MAX) { phase2(0); return; }
      setTimeout(() => phase1(att + 1), STEP);
    }

    function phase2(att) {  // wait for result to clear
      if (_kioskPaused) return;
      if (!isKioskResultVisible() || att >= PHASE_MAX) { onReady(); return; }
      setTimeout(() => phase2(att + 1), STEP);
    }

    phase1(0);
  }

  // Find the badge/scan input on the kiosk page
  function getKioskInput() {
    for (const sel of [
      'input[name="badgeId"]', 'input[id="badgeId"]',
      'input[name="badge"]',   'input[id="badge"]',
      'input[name="id"]',      'input[id="scanInput"]',
      'input[name="scan"]',    'input[name="barcode"]',
      'input[placeholder*="badge" i]', 'input[placeholder*="scan" i]',
      'input[placeholder*="id" i]',
    ]) {
      const el = document.querySelector(sel);
      if (el && !el.readOnly && !el.disabled) return el;
    }
    // Fallback: first visible, writable text input
    return [...document.querySelectorAll(
      'input[type="text"], input[type="search"], input:not([type])'
    )].find(el => !el.readOnly && !el.disabled && el.offsetWidth > 40) ?? null;
  }

  function initFCLM() {
    makePanel();
    const state   = loadState();
    const logins  = state.logins  || [];
    const results = state.results || {};

    renderOutput(state);

    if (!logins.length) {
      setStatus('No logins stored. Go to scheduling.amazon.com first.');
      addBtn('🗑️ Clear All', doReset, 'blp-sec');
      renderExtraFCLMSection();
      renderLearningFCLMSection();
      return;
    }

    if (logins.length > 0 && (state.current || 0) >= logins.length) {
      state.active = false;
      saveState(state);
      setStatus(`✅ All ${logins.length} logins processed.`);
      clearBtns();
      addCopyButtons(state);
      addBtn('🔄 Reset All', doReset, 'blp-sec');
      renderExtraFCLMSection();
      renderLearningFCLMSection();
      return;
    }

    // Active — check if the current page already has a badge result loaded
    if (state.active) {
      const login = logins[state.current || 0];
      // Only accept a badge if the page is showing the correct employee
      const pageLogin = getPageLogin();
      if (pageLogin === login.toLowerCase()) {
        const badge = extractBadge();
        if (badge) { saveBadgeAndAdvance(badge); return; }
      }

      setStatus(`<span class="blp-dot"></span>Searching: <b>${login}</b>`);
      setProgress(`${(state.current || 0) + 1} / ${logins.length}`);
      searchLogin(login);
      renderExtraFCLMSection();
      renderLearningFCLMSection();
      return;
    }

    // Idle
    const doneCount = Object.keys(results).length;
    const started   = doneCount > 0;
    setStatus(`${logins.length} logins queued.${started ? ` ${doneCount} done.` : ''}`);

    addBtn(started ? '▶️ Resume Lookup' : '▶️ Start Badge Lookup', () => {
      const s  = loadState();
      s.active = true;
      saveState(s);
      clearBtns();
      setStatus('<span class="blp-dot"></span>Starting…');
      const login = (s.logins || [])[s.current || 0];
      searchLogin(login);
    });

    if (started) addCopyButtons(state);
    addBtn('🗑️ Clear All', doReset, 'blp-sec');
    renderExtraFCLMSection();
    renderLearningFCLMSection();
  }

  // ── Type login into the top-right FCLM search bar and submit ─────────────────
  function searchLogin(login) {
    const input = getFCLMSearchInput();
    if (!input) {
      setStatus('⚠️ FCLM search bar not found.');
      clearBtns();
      addBtn('🔄 Retry', () => { clearBtns(); setTimeout(() => searchLogin(login), 1000); });
      return;
    }

    // Clear and fill
    input.value = '';
    input.focus();
    setReactInput(input, login);

    setStatus(`<span class="blp-dot"></span>Searching: <b>${login}</b>`);

    // Submit: try Enter key, then form submit
    setTimeout(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keypress',{ key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup',   { key: 'Enter', keyCode: 13, bubbles: true }));

      // Also try clicking a nearby search button
      const form = input.closest('form');
      if (form) {
        const btn = form.querySelector('input[type="submit"], button[type="submit"], button');
        if (btn) btn.click();
      }

      pollForBadge(login, 0);
    }, 400);
  }

  // ── Find the top-right FCLM search input ─────────────────────────────────────
  // FCLM is a traditional JSP app — the search bar is in a <td> in a top
  // navigation table, NOT inside HTML5 <header>/<nav> elements.
  function getFCLMSearchInput() {
    // Strategy 1: specific FCLM field names/IDs
    for (const sel of [
      'input[name="employeeId"]','input[id="employeeId"]',
      'input[name="id"]',       'input[id="id"]',
      'input[name="searchTerm"]','input[id="searchTerm"]',
      'input[name="search"]',   'input[id="search"]',
      'input[name="q"]',        'input[id="searchBox"]',
      'input[name="employee"]', 'input[name="login"]',
    ]) {
      const el = document.querySelector(sel);
      if (el && !el.readOnly && !el.disabled) return el;
    }

    // Strategy 2: input inside the same form as a search/Q/magnifier button
    for (const btn of document.querySelectorAll(
      'input[type="image"], input[type="submit"], button[type="submit"], button'
    )) {
      const hint = (btn.value || btn.title || btn.alt || btn.textContent || '').trim().toLowerCase();
      const src  = (btn.src || btn.getAttribute('src') || '').toLowerCase();
      if (/^(search|go|q|find)$/.test(hint) || src.includes('search') || src.includes('glass') || hint === '') {
        const form = btn.closest('form');
        if (form) {
          const inp = form.querySelector(
            'input[type="text"], input[type="search"], input:not([type])'
          );
          if (inp && !inp.readOnly && !inp.disabled) return inp;
        }
      }
    }

    // Strategy 3: first text input rendered in the top 100 px of the viewport
    // (search bar is always above the main content area)
    const allText = [...document.querySelectorAll(
      'input[type="text"], input[type="search"], input:not([type])'
    )].filter(el => !el.readOnly && !el.disabled && el.offsetWidth > 40);

    const topInput = allText.find(el => el.getBoundingClientRect().top < 150);
    if (topInput) return topInput;

    // Strategy 4: first visible text input anywhere
    return allText.find(el => el.offsetWidth > 0) ?? null;
  }

  // ── Read the login shown on the current FCLM employee page ──────────────────
  // Returns lowercase login, or null if not on a loaded employee page.
  // Checks multiple sources because the exact DOM structure can vary.
  function getPageLogin() {
    // Source 1: <td> whose text is "Login" or "Login:" → sibling td holds the value
    for (const cell of document.querySelectorAll('td, th')) {
      if (!/^login:?$/i.test(cell.textContent.trim())) continue;
      const next = cell.nextElementSibling;
      if (next) {
        const val = next.textContent.trim().split(/\s+/)[0].toLowerCase();
        if (LOGIN_RE.test(val)) return val;
      }
    }
    // Source 2: page heading text like "Tucker,Stephen (stytucke)"
    for (const el of document.querySelectorAll(
      'h1, h2, h3, h4, [class*="header"], [class*="title"], [class*="employee"], td.header, th'
    )) {
      const m = el.textContent.match(/\(([a-z][a-z0-9]{2,11})\)/i);
      if (m) return m[1].toLowerCase();
    }
    // Source 3: URL query param ?employeeId=xxx or ?login=xxx
    const qm = location.search.match(/[?&](?:employeeId|login|alias)=([a-z][a-z0-9]{2,11})(?:&|$)/i);
    if (qm) return qm[1].toLowerCase();
    return null;
  }

  // ── Poll for badge after search ───────────────────────────────────────────────
  function pollForBadge(login, attempt) {
    const MAX = 30;   // 15 s max
    const GAP = 500;
    const target = login.toLowerCase();

    // Verify the page has actually navigated to the correct employee.
    // Without this, a stale page from the previous search yields the wrong badge.
    const pageLogin = getPageLogin();
    if (pageLogin && pageLogin !== target) {
      // Page still shows a different employee — keep waiting
      if (attempt >= MAX) { showBadgeNotFound(login); return; }
      setTimeout(() => pollForBadge(login, attempt + 1), GAP);
      return;
    }

    // Accept badge when:
    //   a) page explicitly shows the correct employee login, OR
    //   b) we can't read the login (null) but waited ≥1.5 s — avoids infinite loop
    //      if getPageLogin() can't find its anchor on this particular page layout.
    const badge = extractBadge();
    if (badge && (pageLogin === target || (!pageLogin && attempt >= 3))) {
      saveBadgeAndAdvance(badge); return;
    }

    // If a search results table appeared, click the first matching row
    if (attempt >= 3) {
      const resultLink = findSearchResultLink(login);
      if (resultLink) {
        setStatus(`<span class="blp-dot"></span>Clicking result for <b>${login}</b>…`);
        resultLink.click();
        setTimeout(() => pollForBadge(login, attempt + 1), 1500);
        return;
      }
    }

    if (attempt >= 4 && /no.*employee|not.*found|invalid/i.test(document.body.innerText)) {
      showBadgeNotFound(login);
      return;
    }

    if (attempt >= MAX) { showBadgeNotFound(login); return; }

    setTimeout(() => pollForBadge(login, attempt + 1), GAP);
  }

  // Look for a search-result link matching the login
  function findSearchResultLink(login) {
    const re = new RegExp(`\\b${login}\\b`, 'i');
    for (const a of document.querySelectorAll('table a, [class*="result"] a, [class*="Result"] a')) {
      if (re.test(a.textContent.trim())) return a;
    }
    return null;
  }

  // ── Badge found — save and continue ──────────────────────────────────────────
  function saveBadgeAndAdvance(badge) {
    const state = loadState();
    const login = (state.logins || [])[state.current || 0];
    state.results[login] = badge;
    state.current = (state.current || 0) + 1;
    saveState(state);
    renderOutput(state);

    const total = (state.logins || []).length;
    const pct   = Math.round(state.current / total * 100);

    if (state.current >= total) {
      state.active = false;
      saveState(state);
      setStatus(`✅ Complete — ${total} badges collected.`);
      setProgress('');
      clearBtns();
      addCopyButtons(state);
      addBtn('🔄 Reset All', doReset, 'blp-sec');
    } else {
      setStatus(`✔ ${login} → ${badge}`);
      setProgress(`${state.current} / ${total} (${pct}%)`);
      setTimeout(() => searchLogin((loadState().logins || [])[state.current]), 800);
    }
  }

  // ── Badge not found / timeout ─────────────────────────────────────────────────
  function showBadgeNotFound(login) {
    const state = loadState();
    setStatus(`⚠️ Badge not found for "<b>${login}</b>".`);
    setProgress(`${(state.current || 0) + 1} / ${(state.logins || []).length}`);
    clearBtns();

    addBtn('⏭️ Skip & Continue', () => {
      const s = loadState();
      s.results[(s.logins || [])[s.current || 0]] = 'NOT_FOUND';
      s.current = (s.current || 0) + 1;
      saveState(s);
      renderOutput(s);
      if (s.current < (s.logins || []).length) {
        clearBtns();
        searchLogin((s.logins || [])[s.current]);
      } else {
        s.active = false;
        saveState(s);
        setStatus(`✅ Complete — ${(s.logins || []).length} processed.`);
        clearBtns();
        addCopyButtons(s);
        addBtn('🔄 Reset All', doReset, 'blp-sec');
      }
    });

    addBtn('🔄 Retry', () => { clearBtns(); searchLogin(login); });

    addBtn('🛑 Stop', () => {
      const s = loadState();
      s.active = false;
      saveState(s);
      setStatus('Lookup paused.');
      clearBtns();
      addBtn('▶️ Resume', () => {
        const s2 = loadState(); s2.active = true; saveState(s2);
        clearBtns();
        searchLogin((s2.logins || [])[s2.current || 0]);
      });
      if (Object.keys(s.results || {}).length) addCopyButtons(s);
      addBtn('🗑️ Clear All', doReset, 'blp-sec');
    }, 'blp-sec');
  }

  // ── Copy buttons ──────────────────────────────────────────────────────────────
  function addCopyButtons(state) {
    addBtn('📋 Copy Login + Badge (TSV)', () => {
      const txt = (state.logins || [])
        .map(l => `${l}\t${(state.results || {})[l] || 'NOT_FOUND'}`)
        .join('\n');
      navigator.clipboard.writeText(txt).then(() => setStatus('Copied TSV!'));
    });
    addBtn('📋 Copy Badge Numbers Only', () => {
      const txt = (state.logins || [])
        .map(l => (state.results || {})[l] || '')
        .filter(b => b && b !== 'NOT_FOUND')
        .join('\n');
      navigator.clipboard.writeText(txt).then(() => setStatus('Copied badge list!'));
    });
  }

  // ── Extract badge number from current FCLM page ───────────────────────────────
  function extractBadge() {
    // Strategy 1: <td>Badge</td> → next sibling td
    for (const cell of document.querySelectorAll('td')) {
      if (cell.textContent.trim() !== 'Badge') continue;
      const next = cell.nextElementSibling;
      if (next) {
        const m = next.textContent.match(/\b(\d{6,12})\b/);
        if (m) return m[1];
      }
      const row = cell.closest('tr');
      if (row) {
        const tds = [...row.querySelectorAll('td')];
        for (let i = 0; i < tds.length - 1; i++) {
          if (tds[i].textContent.trim() === 'Badge') {
            const m = tds[i + 1].textContent.match(/\b(\d{6,12})\b/);
            if (m) return m[1];
          }
        }
      }
    }
    // Strategy 2: "Badge" label → adjacent number element
    let hitBadge = false;
    for (const el of document.querySelectorAll('th,td,dt,dd,label,span,div')) {
      if (hitBadge) {
        const m = el.textContent.trim().match(/^\d{6,12}$/);
        if (m) return m[0];
        hitBadge = false;
      }
      if (el.textContent.trim() === 'Badge') hitBadge = true;
    }
    return null;
  }

  // ══════════════════════════════════════════════════════════════════════════════
  //  EXTRA LOGINS — manual input, independent FCLM lookup + kiosk scan
  // ══════════════════════════════════════════════════════════════════════════════

  function _extraSep() {
    const d = document.createElement('div');
    d.setAttribute('style', 'border-top:1px solid #ddd;margin:8px 0 5px;');
    return d;
  }
  function _extraLabel(text) {
    const d = document.createElement('div');
    d.setAttribute('style', 'font-size:11px;font-weight:700;color:#444;margin-bottom:4px;');
    d.textContent = text;
    return d;
  }
  function _smallBtn(el, color = '#1565c0') {
    el.setAttribute('style', `display:block;width:100%;margin:3px 0;padding:4px 0;background:${color};color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600;`);
    el.onmouseenter = () => { el.style.opacity = '0.85'; };
    el.onmouseleave = () => { el.style.opacity = '1'; };
  }

  // ── Scheduling page: textarea to paste extra logins ──────────────────────────
  function renderExtraLoginsInput() {
    const area = $('blp-extra-area');
    if (!area) return;
    area.innerHTML = '';

    const state = loadState();
    const existing = state.extraLogins || [];

    area.appendChild(_extraSep());
    area.appendChild(_extraLabel('📋 Extra Logins (manual)'));

    const ta = document.createElement('textarea');
    ta.id = 'blp-extra-ta';
    ta.placeholder = 'Paste logins here, one per line…';
    ta.setAttribute('style', 'display:block;width:100%;height:65px;font:11px/1.4 monospace;border:1px solid #ccc;border-radius:4px;padding:4px;box-sizing:border-box;resize:vertical;color:#222;background:#fafafa;');
    area.appendChild(ta);

    const countEl = document.createElement('div');
    countEl.setAttribute('style', 'font-size:10px;color:#888;margin:2px 0 3px;');
    countEl.textContent = existing.length ? `${existing.length} extra login(s) saved.` : '';
    area.appendChild(countEl);

    const saveBtn = document.createElement('button');
    _smallBtn(saveBtn, '#00695c');
    saveBtn.textContent = '💾 Save Extra Logins';
    saveBtn.onclick = () => {
      const raw = ta.value.trim()
        .split(/[\n,]+/)
        .map(s => s.trim().toLowerCase())
        .filter(s => LOGIN_RE.test(s));
      if (!raw.length) { setStatus('No valid logins found in the extra input.'); return; }
      const s = loadState();
      const set2 = new Set(s.extraLogins || []);
      raw.forEach(l => set2.add(l));
      s.extraLogins    = [...set2];
      s.extraResults   = s.extraResults   || {};
      s.extraCurrent   = s.extraCurrent   || 0;
      s.extraActive    = false;
      saveState(s);
      ta.value = '';
      countEl.textContent = `${set2.size} extra login(s) saved.`;
      setStatus(`✅ ${raw.length} extra logins added (${set2.size} total).`);
    };
    area.appendChild(saveBtn);

    if (existing.length) {
      const clearBtn = document.createElement('button');
      _smallBtn(clearBtn, '#b71c1c');
      clearBtn.textContent = '🗑️ Clear Extra Logins';
      clearBtn.onclick = () => {
        const s = loadState();
        ['extraLogins','extraResults','extraCurrent','extraActive',
         'extraKioskCurrent','extraKioskActive'].forEach(k => delete s[k]);
        saveState(s);
        countEl.textContent = '';
        clearBtn.remove();
        setStatus('Extra logins cleared.');
      };
      area.appendChild(clearBtn);
    }
  }

  // ── FCLM page: extra lookup section ─────────────────────────────────────────
  function renderExtraFCLMSection() {
    const area = $('blp-extra-area');
    if (!area) return;
    area.innerHTML = '';

    const state       = loadState();
    const extraLogins = state.extraLogins || [];
    const doneCount   = Object.keys(state.extraResults || {}).length;
    const allDone     = extraLogins.length > 0 &&
                        (state.extraCurrent || 0) >= extraLogins.length;

    area.appendChild(_extraSep());
    area.appendChild(_extraLabel(
      '\uD83D\uDCCB Extra Logins' + (extraLogins.length ? ': ' + extraLogins.length + ' queued' : '')
    ));

    // ── All done ────────────────────────────────────────────────────────────────────────────
    if (allDone) {
      const msg = document.createElement('div');
      msg.setAttribute('style', 'font-size:11px;color:#2e7d32;margin:2px 0 4px;');
      msg.textContent = '\u2705 All ' + extraLogins.length + ' extra logins processed.';
      area.appendChild(msg);
      const mkSmall = (label, fn, col) => {
        const b = document.createElement('button'); _smallBtn(b, col || '#1565c0');
        b.textContent = label; b.onclick = fn; area.appendChild(b);
      };
      mkSmall('\uD83D\uDCCB Copy Extra TSV', () => {
        const t = extraLogins.map(l => l + '\t' + ((state.extraResults || {})[l] || 'NOT_FOUND')).join('\n');
        navigator.clipboard.writeText(t).then(() => setStatus('Copied Extra TSV!'));
      });
      mkSmall('\uD83D\uDCCB Copy Extra Badges Only', () => {
        const t = extraLogins.map(l => (state.extraResults || {})[l] || '').filter(b => b && b !== 'NOT_FOUND').join('\n');
        navigator.clipboard.writeText(t).then(() => setStatus('Copied Extra badges!'));
      });
      mkSmall('\uD83D\uDDD1\uFE0F Clear Extra', () => {
        const s = loadState();
        ['extraLogins','extraResults','extraCurrent','extraActive',
         'extraKioskCurrent','extraKioskActive'].forEach(k => delete s[k]);
        saveState(s); renderExtraFCLMSection();
      }, '#b71c1c');
      return;
    }

    // ── Auto-resume if active (page reload mid-run) ───────────────────────────────────────────────────
    if (state.extraActive) {
      const login = extraLogins[state.extraCurrent || 0];
      const pageLogin = getPageLogin();
      if (pageLogin === login.toLowerCase()) {
        const badge = extractBadge();
        if (badge) { saveExtraBadgeAndAdvance(badge); return; }
      }
      setStatus('<span class=\"blp-dot\"></span>[Extra] Searching: <b>' + login + '</b>');
      setProgress('Extra ' + ((state.extraCurrent || 0) + 1) + ' / ' + extraLogins.length);
      searchExtraLogin(login);
      return;
    }

    // ── Textarea input (always shown when not running) ───────────────────────────────────────────────────────────────
    const ta = document.createElement('textarea');
    ta.placeholder = 'Paste Extra logins, one per line\u2026';
    ta.setAttribute('style', 'display:block;width:100%;height:55px;font:11px/1.4 monospace;border:1px solid #ccc;border-radius:4px;padding:4px;box-sizing:border-box;resize:vertical;color:#222;background:#fafafa;');
    area.appendChild(ta);

    const countEl = document.createElement('div');
    countEl.setAttribute('style', 'font-size:10px;color:#888;margin:2px 0 3px;');
    countEl.textContent = extraLogins.length
      ? extraLogins.length + ' login(s) saved.' + (doneCount ? ' ' + doneCount + ' done.' : '')
      : '';
    area.appendChild(countEl);

    const saveBtn = document.createElement('button');
    _smallBtn(saveBtn, '#00695c');
    saveBtn.textContent = '\uD83D\uDCBE Save Extra Logins';
    saveBtn.onclick = () => {
      const raw = ta.value.trim().split(/[\n,]+/).map(s => s.trim().toLowerCase()).filter(s => LOGIN_RE.test(s));
      if (!raw.length) { setStatus('No valid logins in Extra input.'); return; }
      const s = loadState();
      const set2 = new Set(s.extraLogins || []);
      raw.forEach(l => set2.add(l));
      s.extraLogins   = [...set2];
      s.extraResults  = s.extraResults  || {};
      s.extraCurrent  = s.extraCurrent  || 0;
      s.extraActive   = false;
      saveState(s);
      ta.value = '';
      countEl.textContent = set2.size + ' login(s) saved.';
      setStatus('\u2705 ' + raw.length + ' Extra logins added (' + set2.size + ' total).');
      renderExtraFCLMSection();
    };
    area.appendChild(saveBtn);

    if (!extraLogins.length) return;

    // ── Block if main or learning is actively using the search bar ───────────────────────────────────────────────────────────
    if (state.active || state.learningActive) {
      const warn = document.createElement('div');
      warn.setAttribute('style', 'font-size:10px;color:#e65100;margin:3px 0 2px;');
      warn.textContent = '\u26A0 Pause ' + (state.active ? 'main' : 'learning') + ' lookup first.';
      area.appendChild(warn);
      return;
    }

    const startBtn = document.createElement('button');
    _smallBtn(startBtn, '#1565c0');
    startBtn.textContent = doneCount > 0 ? '\u25B6\uFE0F Resume Extra Lookup' : '\u25B6\uFE0F Start Extra Lookup';
    startBtn.onclick = () => {
      const s = loadState();
      s.extraActive = true;
      saveState(s);
      clearBtns();
      area.innerHTML = '';
      setStatus('<span class=\"blp-dot\"></span>Starting extra lookup\u2026');
      const login = (s.extraLogins || [])[s.extraCurrent || 0];
      searchExtraLogin(login);
    };
    area.appendChild(startBtn);
  }

  // ── Extra FCLM lookup functions (parallel to main, operate on extra* fields) ─
  function searchExtraLogin(login) {
    const input = getFCLMSearchInput();
    if (!input) {
      setStatus('⚠️ FCLM search bar not found.');
      clearBtns();
      addBtn('🔄 Retry (Extra)', () => { clearBtns(); setTimeout(() => searchExtraLogin(login), 1000); });
      return;
    }
    input.value = '';
    input.focus();
    setReactInput(input, login);
    setStatus(`<span class="blp-dot"></span>[Extra] Searching: <b>${login}</b>`);
    setTimeout(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keypress',{ key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup',   { key: 'Enter', keyCode: 13, bubbles: true }));
      const form = input.closest('form');
      if (form) {
        const btn = form.querySelector('input[type="submit"], button[type="submit"], button');
        if (btn) btn.click();
      }
      pollForExtraBadge(login, 0);
    }, 400);
  }

  function pollForExtraBadge(login, attempt) {
    const MAX = 30; const GAP = 500;
    const target = login.toLowerCase();
    const pageLogin = getPageLogin();
    if (pageLogin && pageLogin !== target) {
      if (attempt >= MAX) { showExtraBadgeNotFound(login); return; }
      setTimeout(() => pollForExtraBadge(login, attempt + 1), GAP);
      return;
    }
    const badge = extractBadge();
    if (badge && (pageLogin === target || (!pageLogin && attempt >= 3))) {
      saveExtraBadgeAndAdvance(badge); return;
    }
    if (attempt >= 3) {
      const link = findSearchResultLink(login);
      if (link) {
        setStatus(`<span class="blp-dot"></span>[Extra] Clicking result for <b>${login}</b>…`);
        link.click();
        setTimeout(() => pollForExtraBadge(login, attempt + 1), 1500);
        return;
      }
    }
    if (attempt >= 4 && /no.*employee|not.*found|invalid/i.test(document.body.innerText)) {
      showExtraBadgeNotFound(login); return;
    }
    if (attempt >= MAX) { showExtraBadgeNotFound(login); return; }
    setTimeout(() => pollForExtraBadge(login, attempt + 1), GAP);
  }

  function saveExtraBadgeAndAdvance(badge) {
    const state = loadState();
    const login = (state.extraLogins || [])[state.extraCurrent || 0];
    state.extraResults           = state.extraResults || {};
    state.extraResults[login]    = badge;
    state.extraCurrent           = (state.extraCurrent || 0) + 1;
    saveState(state);

    const total = (state.extraLogins || []).length;
    const pct   = Math.round(state.extraCurrent / total * 100);

    if (state.extraCurrent >= total) {
      state.extraActive = false;
      saveState(state);
      setStatus(`✅ Extra complete — ${total} badges collected.`);
      setProgress('');
      clearBtns();
      _addExtraCopyButtons(state);
      addBtn('🗑️ Clear All', doReset, 'blp-sec');
    } else {
      setStatus(`✔ [Extra] ${login} → ${badge}`);
      setProgress(`Extra ${state.extraCurrent} / ${total} (${pct}%)`);
      setTimeout(() => searchExtraLogin((loadState().extraLogins || [])[state.extraCurrent]), 800);
    }
  }

  function showExtraBadgeNotFound(login) {
    const state = loadState();
    setStatus(`⚠️ [Extra] Badge not found for "<b>${login}</b>".`);
    setProgress(`Extra ${(state.extraCurrent || 0) + 1} / ${(state.extraLogins || []).length}`);
    clearBtns();
    addBtn('⏭️ Skip & Continue', () => {
      const s = loadState();
      s.extraResults = s.extraResults || {};
      s.extraResults[(s.extraLogins || [])[s.extraCurrent || 0]] = 'NOT_FOUND';
      s.extraCurrent = (s.extraCurrent || 0) + 1;
      saveState(s);
      if (s.extraCurrent < (s.extraLogins || []).length) {
        clearBtns();
        searchExtraLogin((s.extraLogins || [])[s.extraCurrent]);
      } else {
        s.extraActive = false; saveState(s);
        setStatus(`✅ Extra complete — ${(s.extraLogins || []).length} processed.`);
        clearBtns(); _addExtraCopyButtons(s); addBtn('🗑️ Clear All', doReset, 'blp-sec');
      }
    });
    addBtn('🔄 Retry', () => { clearBtns(); searchExtraLogin(login); });
    addBtn('🛑 Stop Extra', () => {
      const s = loadState(); s.extraActive = false; saveState(s);
      setStatus('Extra lookup paused.');
      clearBtns();
      addBtn('▶️ Resume Extra', () => {
        const s2 = loadState(); s2.extraActive = true; saveState(s2);
        clearBtns();
        searchExtraLogin((s2.extraLogins || [])[s2.extraCurrent || 0]);
      });
      _addExtraCopyButtons(s);
      addBtn('🗑️ Clear All', doReset, 'blp-sec');
    }, 'blp-sec');
  }

  function _addExtraCopyButtons(state) {
    addBtn('📋 Copy Extra Login + Badge (TSV)', () => {
      const t = (state.extraLogins || [])
        .map(l => `${l}\t${(state.extraResults || {})[l] || 'NOT_FOUND'}`)
        .join('\n');
      navigator.clipboard.writeText(t).then(() => setStatus('Copied extra TSV!'));
    });
    addBtn('📋 Copy Extra Badge Numbers Only', () => {
      const t = (state.extraLogins || [])
        .map(l => (state.extraResults || {})[l] || '')
        .filter(b => b && b !== 'NOT_FOUND')
        .join('\n');
      navigator.clipboard.writeText(t).then(() => setStatus('Copied extra badges!'));
    });
  }

  // ── Monopoly page: extra kiosk section ──────────────────────────────────────
  function getExtraBadgeList(s) {
    return (s.extraLogins || [])
      .map(l => (s.extraResults || {})[l])
      .filter(b => b && b !== 'NOT_FOUND');
  }

  function renderExtraKioskSection() {
    const area = $('blp-extra-area');
    if (!area) return;
    area.innerHTML = '';

    const state  = loadState();
    const badges = getExtraBadgeList(state);
    if (!badges.length) return;

    area.appendChild(_extraSep());
    area.appendChild(_extraLabel(`📋 Extra Badges: ${badges.length} ready`));

    const progEl = document.createElement('div');
    progEl.id = 'blp-extra-progress';
    progEl.setAttribute('style', 'font-size:10px;color:#888;margin:2px 0 3px;');
    const cur = state.extraKioskCurrent || 0;
    progEl.textContent = `${cur} / ${badges.length} scanned`;
    area.appendChild(progEl);

    if (cur >= badges.length) {
      const msg = document.createElement('div');
      msg.setAttribute('style', 'font-size:11px;color:#2e7d32;margin:2px 0;');
      msg.textContent = `✅ All ${badges.length} extra badges submitted.`;
      area.appendChild(msg);
      const restartBtn = document.createElement('button');
      _smallBtn(restartBtn, '#555');
      restartBtn.textContent = '🔄 Restart Extra Scan';
      restartBtn.onclick = doExtraKioskReset;
      area.appendChild(restartBtn);
      return;
    }

    const btnArea = document.createElement('div');
    btnArea.id = 'blp-extra-btns';
    area.appendChild(btnArea);

    const addExtraBtn = (label, onClick, color = '#1565c0') => {
      const b = document.createElement('button');
      _smallBtn(b, color);
      b.textContent = label;
      b.onclick = onClick;
      btnArea.appendChild(b);
    };

    if (state.extraKioskActive) {
      _extraKioskPaused = false;
      progEl.textContent = `▶ Running… ${cur + 1} / ${badges.length}`;
      addExtraBtn('⏸️ Pause Extra', () => {
        _extraKioskPaused = true;
        const s = loadState(); s.extraKioskActive = false; saveState(s);
        btnArea.innerHTML = '';
        progEl.textContent = `⏸ Paused — ${cur} / ${badges.length}`;
        addExtraBtn('▶️ Resume Extra', () => {
          const s2 = loadState(); s2.extraKioskActive = true; saveState(s2);
          _extraKioskPaused = false;
          renderExtraKioskSection();
        }, '#1565c0');
        addExtraBtn('🔄 Restart Extra', doExtraKioskReset, '#555');
      }, '#455a64');
      setTimeout(() => runExtraKioskLoop(badges, cur), 1000);
    } else {
      addExtraBtn(cur > 0 ? '▶️ Resume Extra Scan' : '▶️ Start Extra Scan', () => {
        const s = loadState(); s.extraKioskActive = true; saveState(s);
        _extraKioskPaused = false;
        renderExtraKioskSection();
      }, '#1565c0');
      if (cur > 0) addExtraBtn('🔄 Restart Extra from #1', doExtraKioskReset, '#555');
    }
  }

  function doExtraKioskReset() {
    const s = loadState();
    s.extraKioskCurrent = 0;
    s.extraKioskActive  = false;
    saveState(s);
    location.reload();
  }

  function runExtraKioskLoop(badges, idx) {
    if (_extraKioskPaused) return;

    if (idx >= badges.length) {
      const s = loadState(); s.extraKioskActive = false; saveState(s);
      const area = $('blp-extra-area');
      if (area) { area.innerHTML = ''; renderExtraKioskSection(); }
      return;
    }

    const badge  = badges[idx];
    const progEl = $('blp-extra-progress');
    if (progEl) progEl.textContent = `⏳ Entering: ${badge} (${idx + 1}/${badges.length})`;

    const input = getKioskInput();
    if (!input) {
      if (progEl) progEl.textContent = `⚠ Input not found — retrying…`;
      setTimeout(() => runExtraKioskLoop(badges, idx), 1500);
      return;
    }

    input.value = ''; input.focus();
    setReactInput(input, badge);

    setTimeout(() => {
      const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown',  enterOpts));
      input.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
      input.dispatchEvent(new KeyboardEvent('keyup',    enterOpts));
      const form = input.closest('form');
      if (form) {
        try { form.requestSubmit(); } catch (_) {
          const btn = form.querySelector('button[type="submit"], input[type="submit"]');
          if (btn) btn.click(); else form.submit();
        }
      }

      const s = loadState();
      s.extraKioskCurrent = idx + 1;
      saveState(s);
      if (progEl) progEl.textContent = `⏳ Waiting… ${badge} (${idx + 1}/${badges.length})`;

      waitForKioskCycle(() => {
        if (progEl) progEl.textContent = `✔ ${badge} — ${idx + 1}/${badges.length}`;
        if (!_extraKioskPaused) runExtraKioskLoop(badges, idx + 1);
      });
    }, 400);
  }


  // ══════════════════════════════════════════════════════════════════════════════
  //  LEARNING LOGINS — separate labelled list, independent FCLM lookup + kiosk
  // ══════════════════════════════════════════════════════════════════════════════

  // ── FCLM page: Learning lookup section (textarea input + controls) ───────────
  function renderLearningFCLMSection() {
    const area = $('blp-learning-area');
    if (!area) return;
    area.innerHTML = '';

    const state          = loadState();
    const learningLogins = state.learningLogins || [];
    const doneCount      = Object.keys(state.learningResults || {}).length;
    const allDone        = learningLogins.length > 0 &&
                           (state.learningCurrent || 0) >= learningLogins.length;

    area.appendChild(_extraSep());
    area.appendChild(_extraLabel(
      '\uD83C\uDF93 Learning' + (learningLogins.length ? ': ' + learningLogins.length + ' queued' : ' Logins')
    ));

    // ── All done ──────────────────────────────────────────────────────────────
    if (allDone) {
      const msg = document.createElement('div');
      msg.setAttribute('style', 'font-size:11px;color:#2e7d32;margin:2px 0 4px;');
      msg.textContent = '\u2705 All ' + learningLogins.length + ' learning logins processed.';
      area.appendChild(msg);
      const mkSmall = (label, fn, col) => {
        const b = document.createElement('button'); _smallBtn(b, col || '#1565c0');
        b.textContent = label; b.onclick = fn; area.appendChild(b);
      };
      mkSmall('\uD83D\uDCCB Copy Learning TSV', () => {
        const t = learningLogins.map(l => l + '\t' + ((state.learningResults || {})[l] || 'NOT_FOUND')).join('\n');
        navigator.clipboard.writeText(t).then(() => setStatus('Copied Learning TSV!'));
      });
      mkSmall('\uD83D\uDCCB Copy Learning Badges Only', () => {
        const t = learningLogins.map(l => (state.learningResults || {})[l] || '').filter(b => b && b !== 'NOT_FOUND').join('\n');
        navigator.clipboard.writeText(t).then(() => setStatus('Copied Learning badges!'));
      });
      mkSmall('\uD83D\uDDD1\uFE0F Clear Learning', () => {
        const s = loadState();
        ['learningLogins','learningResults','learningCurrent','learningActive',
         'learningKioskCurrent','learningKioskActive'].forEach(k => delete s[k]);
        saveState(s); renderLearningFCLMSection();
      }, '#b71c1c');
      return;
    }

    // ── Auto-resume if active (mirrors extraActive pattern) ───────────────────
    if (state.learningActive) {
      const login = learningLogins[state.learningCurrent || 0];
      const pageLogin = getPageLogin();
      if (pageLogin === login.toLowerCase()) {
        const badge = extractBadge();
        if (badge) { saveLearningBadgeAndAdvance(badge); return; }
      }
      setStatus('<span class="blp-dot"></span>[Learning] Searching: <b>' + login + '</b>');
      setProgress('Learning ' + ((state.learningCurrent || 0) + 1) + ' / ' + learningLogins.length);
      searchLearningLogin(login);
      return;
    }

    // ── Textarea input (always shown when not running) ────────────────────────
    const ta = document.createElement('textarea');
    ta.placeholder = 'Paste Learning logins, one per line\u2026';
    ta.setAttribute('style', 'display:block;width:100%;height:55px;font:11px/1.4 monospace;border:1px solid #ccc;border-radius:4px;padding:4px;box-sizing:border-box;resize:vertical;color:#222;background:#fafafa;');
    area.appendChild(ta);

    const countEl = document.createElement('div');
    countEl.setAttribute('style', 'font-size:10px;color:#888;margin:2px 0 3px;');
    countEl.textContent = learningLogins.length
      ? learningLogins.length + ' login(s) saved.' + (doneCount ? ' ' + doneCount + ' done.' : '')
      : '';
    area.appendChild(countEl);

    const saveBtn = document.createElement('button');
    _smallBtn(saveBtn, '#00695c');
    saveBtn.textContent = '\uD83D\uDCBE Save Learning Logins';
    saveBtn.onclick = () => {
      const raw = ta.value.trim().split(/[\n,]+/).map(s => s.trim().toLowerCase()).filter(s => LOGIN_RE.test(s));
      if (!raw.length) { setStatus('No valid logins in Learning input.'); return; }
      const s = loadState();
      const set2 = new Set(s.learningLogins || []);
      raw.forEach(l => set2.add(l));
      s.learningLogins  = [...set2];
      s.learningResults = s.learningResults || {};
      s.learningCurrent = s.learningCurrent || 0;
      s.learningActive  = false;
      saveState(s);
      ta.value = '';
      countEl.textContent = set2.size + ' login(s) saved.';
      setStatus('\u2705 ' + raw.length + ' Learning logins added (' + set2.size + ' total).');
      renderLearningFCLMSection();
    };
    area.appendChild(saveBtn);

    if (!learningLogins.length) return;

    // ── Block if main or extra is actively using the search bar ───────────────
    if (state.active || state.extraActive) {
      const warn = document.createElement('div');
      warn.setAttribute('style', 'font-size:10px;color:#e65100;margin:3px 0 2px;');
      warn.textContent = '\u26A0 Pause ' + (state.active ? 'main' : 'extra') + ' lookup first.';
      area.appendChild(warn);
      return;
    }

    // ── Idle: start / resume button ───────────────────────────────────────────
    const startBtn = document.createElement('button');
    _smallBtn(startBtn, '#6a1b9a');
    startBtn.textContent = doneCount > 0 ? '\u25B6\uFE0F Resume Learning Lookup' : '\u25B6\uFE0F Start Learning Lookup';
    startBtn.onclick = () => {
      const s = loadState();
      s.learningActive = true;
      saveState(s);
      clearBtns();
      area.innerHTML = '';
      setStatus('<span class="blp-dot"></span>Starting Learning lookup\u2026');
      searchLearningLogin((s.learningLogins || [])[s.learningCurrent || 0]);
    };
    area.appendChild(startBtn);

    const clearBtn = document.createElement('button');
    _smallBtn(clearBtn, '#b71c1c');
    clearBtn.textContent = '\uD83D\uDDD1\uFE0F Clear Learning';
    clearBtn.onclick = () => {
      const s = loadState();
      ['learningLogins','learningResults','learningCurrent','learningActive',
       'learningKioskCurrent','learningKioskActive'].forEach(k => delete s[k]);
      saveState(s); renderLearningFCLMSection();
    };
    area.appendChild(clearBtn);
  }

  // ── Learning FCLM search + poll ───────────────────────────────────────────────
  function searchLearningLogin(login) {
    const input = getFCLMSearchInput();
    if (!input) {
      setStatus('\u26A0\uFE0F FCLM search bar not found.');
      clearBtns();
      addBtn('\uD83D\uDD04 Retry (Learning)', () => { clearBtns(); setTimeout(() => searchLearningLogin(login), 1000); });
      return;
    }
    input.value = ''; input.focus();
    setReactInput(input, login);
    setStatus('<span class="blp-dot"></span>[Learning] Searching: <b>' + login + '</b>');
    setTimeout(() => {
      input.dispatchEvent(new KeyboardEvent('keydown',  { key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup',    { key: 'Enter', keyCode: 13, bubbles: true }));
      const form = input.closest('form');
      if (form) {
        const btn = form.querySelector('input[type="submit"], button[type="submit"], button');
        if (btn) btn.click();
      }
      pollForLearningBadge(login, 0);
    }, 400);
  }

  function pollForLearningBadge(login, attempt) {
    const MAX = 30; const GAP = 500;
    const target = login.toLowerCase();
    const pageLogin = getPageLogin();
    if (pageLogin && pageLogin !== target) {
      if (attempt >= MAX) { showLearningBadgeNotFound(login); return; }
      setTimeout(() => pollForLearningBadge(login, attempt + 1), GAP);
      return;
    }
    const badge = extractBadge();
    if (badge && (pageLogin === target || (!pageLogin && attempt >= 3))) {
      saveLearningBadgeAndAdvance(badge); return;
    }
    if (attempt >= 3) {
      const link = findSearchResultLink(login);
      if (link) {
        setStatus('<span class="blp-dot"></span>[Learning] Clicking result for <b>' + login + '</b>\u2026');
        link.click();
        setTimeout(() => pollForLearningBadge(login, attempt + 1), 1500);
        return;
      }
    }
    if (attempt >= 4 && /no.*employee|not.*found|invalid/i.test(document.body.innerText)) {
      showLearningBadgeNotFound(login); return;
    }
    if (attempt >= MAX) { showLearningBadgeNotFound(login); return; }
    setTimeout(() => pollForLearningBadge(login, attempt + 1), GAP);
  }

  function saveLearningBadgeAndAdvance(badge) {
    const state = loadState();
    const login = (state.learningLogins || [])[state.learningCurrent || 0];
    state.learningResults          = state.learningResults || {};
    state.learningResults[login]   = badge;
    state.learningCurrent          = (state.learningCurrent || 0) + 1;
    saveState(state);
    const total = (state.learningLogins || []).length;
    const pct   = Math.round(state.learningCurrent / total * 100);
    if (state.learningCurrent >= total) {
      state.learningActive = false;
      saveState(state);
      setStatus('\u2705 Learning complete \u2014 ' + total + ' badges collected.');
      setProgress('');
      clearBtns();
      _addLearningCopyButtons(state);
      addBtn('\uD83D\uDDD1\uFE0F Clear All', doReset, 'blp-sec');
    } else {
      setStatus('\u2714 [Learning] ' + login + ' \u2192 ' + badge);
      setProgress('Learning ' + state.learningCurrent + ' / ' + total + ' (' + pct + '%)');
      setTimeout(() => searchLearningLogin((loadState().learningLogins || [])[state.learningCurrent]), 800);
    }
  }

  function showLearningBadgeNotFound(login) {
    const state = loadState();
    setStatus('\u26A0\uFE0F [Learning] Badge not found for "<b>' + login + '</b>".');
    setProgress('Learning ' + ((state.learningCurrent || 0) + 1) + ' / ' + (state.learningLogins || []).length);
    clearBtns();
    addBtn('\u23ED\uFE0F Skip & Continue', () => {
      const s = loadState();
      s.learningResults = s.learningResults || {};
      s.learningResults[(s.learningLogins || [])[s.learningCurrent || 0]] = 'NOT_FOUND';
      s.learningCurrent = (s.learningCurrent || 0) + 1;
      saveState(s);
      if (s.learningCurrent < (s.learningLogins || []).length) {
        clearBtns();
        searchLearningLogin((s.learningLogins || [])[s.learningCurrent]);
      } else {
        s.learningActive = false; saveState(s);
        setStatus('\u2705 Learning complete \u2014 ' + (s.learningLogins || []).length + ' processed.');
        clearBtns(); _addLearningCopyButtons(s); addBtn('\uD83D\uDDD1\uFE0F Clear All', doReset, 'blp-sec');
      }
    });
    addBtn('\uD83D\uDD04 Retry', () => { clearBtns(); searchLearningLogin(login); });
    addBtn('\uD83D\uDED1 Stop Learning', () => {
      const s = loadState(); s.learningActive = false; saveState(s);
      setStatus('Learning lookup paused.');
      clearBtns();
      addBtn('\u25B6\uFE0F Resume Learning', () => {
        const s2 = loadState(); s2.learningActive = true; saveState(s2);
        clearBtns();
        searchLearningLogin((s2.learningLogins || [])[s2.learningCurrent || 0]);
      });
      _addLearningCopyButtons(s);
      addBtn('\uD83D\uDDD1\uFE0F Clear All', doReset, 'blp-sec');
    }, 'blp-sec');
  }

  function _addLearningCopyButtons(state) {
    addBtn('\uD83D\uDCCB Copy Learning Login + Badge (TSV)', () => {
      const t = (state.learningLogins || []).map(l => l + '\t' + ((state.learningResults || {})[l] || 'NOT_FOUND')).join('\n');
      navigator.clipboard.writeText(t).then(() => setStatus('Copied Learning TSV!'));
    });
    addBtn('\uD83D\uDCCB Copy Learning Badge Numbers Only', () => {
      const t = (state.learningLogins || []).map(l => (state.learningResults || {})[l] || '').filter(b => b && b !== 'NOT_FOUND').join('\n');
      navigator.clipboard.writeText(t).then(() => setStatus('Copied Learning badges!'));
    });
  }

  // ── Monopoly page: Learning kiosk section ────────────────────────────────────
  function getLearningBadgeList(s) {
    return (s.learningLogins || []).map(l => (s.learningResults || {})[l]).filter(b => b && b !== 'NOT_FOUND');
  }

  function renderLearningKioskSection() {
    const area = $('blp-learning-area');
    if (!area) return;
    area.innerHTML = '';

    const state  = loadState();
    const badges = getLearningBadgeList(state);
    if (!badges.length) return;

    area.appendChild(_extraSep());
    area.appendChild(_extraLabel('\uD83C\uDF93 Learning Badges: ' + badges.length + ' ready'));

    const progEl = document.createElement('div');
    progEl.id = 'blp-learning-progress';
    progEl.setAttribute('style', 'font-size:10px;color:#888;margin:2px 0 3px;');
    const cur = state.learningKioskCurrent || 0;
    progEl.textContent = cur + ' / ' + badges.length + ' scanned';
    area.appendChild(progEl);

    if (cur >= badges.length) {
      const msg = document.createElement('div');
      msg.setAttribute('style', 'font-size:11px;color:#2e7d32;margin:2px 0;');
      msg.textContent = '\u2705 All ' + badges.length + ' learning badges submitted.';
      area.appendChild(msg);
      const restartBtn = document.createElement('button');
      _smallBtn(restartBtn, '#555');
      restartBtn.textContent = '\uD83D\uDD04 Restart Learning Scan';
      restartBtn.onclick = doLearningKioskReset;
      area.appendChild(restartBtn);
      return;
    }

    const btnArea = document.createElement('div');
    btnArea.id = 'blp-learning-btns';
    area.appendChild(btnArea);

    const addLBtn = (label, onClick, color) => {
      const b = document.createElement('button');
      _smallBtn(b, color || '#6a1b9a');
      b.textContent = label; b.onclick = onClick;
      btnArea.appendChild(b);
    };

    if (state.learningKioskActive) {
      _learningKioskPaused = false;
      progEl.textContent = '\u25B6 Running\u2026 ' + (cur + 1) + ' / ' + badges.length;
      addLBtn('\u23F8\uFE0F Pause Learning', () => {
        _learningKioskPaused = true;
        const s = loadState(); s.learningKioskActive = false; saveState(s);
        btnArea.innerHTML = '';
        progEl.textContent = '\u23F8 Paused \u2014 ' + cur + ' / ' + badges.length;
        addLBtn('\u25B6\uFE0F Resume Learning', () => {
          const s2 = loadState(); s2.learningKioskActive = true; saveState(s2);
          _learningKioskPaused = false;
          renderLearningKioskSection();
        });
        addLBtn('\uD83D\uDD04 Restart Learning', doLearningKioskReset, '#555');
      }, '#455a64');
      setTimeout(() => runLearningKioskLoop(badges, cur), 1000);
    } else {
      addLBtn(cur > 0 ? '\u25B6\uFE0F Resume Learning Scan' : '\u25B6\uFE0F Start Learning Scan', () => {
        const s = loadState(); s.learningKioskActive = true; saveState(s);
        _learningKioskPaused = false;
        renderLearningKioskSection();
      });
      if (cur > 0) addLBtn('\uD83D\uDD04 Restart Learning from #1', doLearningKioskReset, '#555');
    }
  }

  function doLearningKioskReset() {
    const s = loadState();
    s.learningKioskCurrent = 0;
    s.learningKioskActive  = false;
    saveState(s);
    location.reload();
  }

  function runLearningKioskLoop(badges, idx) {
    if (_learningKioskPaused) return;
    if (idx >= badges.length) {
      const s = loadState(); s.learningKioskActive = false; saveState(s);
      const area = $('blp-learning-area');
      if (area) { area.innerHTML = ''; renderLearningKioskSection(); }
      return;
    }
    const badge  = badges[idx];
    const progEl = $('blp-learning-progress');
    if (progEl) progEl.textContent = '\u23F3 Entering: ' + badge + ' (' + (idx + 1) + '/' + badges.length + ')';

    const input = getKioskInput();
    if (!input) {
      if (progEl) progEl.textContent = '\u26A0 Input not found \u2014 retrying\u2026';
      setTimeout(() => runLearningKioskLoop(badges, idx), 1500);
      return;
    }
    input.value = ''; input.focus();
    setReactInput(input, badge);
    setTimeout(() => {
      const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown',  enterOpts));
      input.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
      input.dispatchEvent(new KeyboardEvent('keyup',    enterOpts));
      const form = input.closest('form');
      if (form) {
        try { form.requestSubmit(); } catch (_) {
          const btn = form.querySelector('button[type="submit"], input[type="submit"]');
          if (btn) btn.click(); else form.submit();
        }
      }
      const s = loadState();
      s.learningKioskCurrent = idx + 1;
      saveState(s);
      if (progEl) progEl.textContent = '\u23F3 Waiting\u2026 ' + badge + ' (' + (idx + 1) + '/' + badges.length + ')';
      waitForKioskCycle(() => {
        if (progEl) progEl.textContent = '\u2714 ' + badge + ' \u2014 ' + (idx + 1) + '/' + badges.length;
        if (!_learningKioskPaused) runLearningKioskLoop(badges, idx + 1);
      });
    }, 400);
  }


})();
