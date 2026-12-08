/*
 * ==========================================================================================
 * ==========================================================================================
 * ==                                                                                      ==
 * ==   ⚠️  VIBECODED  ⚠️                                                                    ==
 * ==                                                                                      ==
 * ==   This script was written with an AI assistant. Read it before you run it.            ==
 * ==   It can DELETE items from your Grok account, and deletes cannot be undone.          ==
 * ==   Use at your own risk. No warranty.                                                 ==
 * ==                                                                                      ==
 * ==========================================================================================
 * ==========================================================================================
 *
 * grok-library-picker-ui — lightweight gallery overlay for your Grok library.
 * MIT License — free to use, copy, edit and share.
 * Paste this whole file into the DevTools console (F12 -> Console) on your Grok library page.
 * Runs only in your own browser. Nothing is uploaded anywhere.
 *
 * - On grok.com the library is read straight from Grok's own list (GET /rest/assets), page by page.
 *   On other pages it falls back to scrolling the page and collecting media.
 * - Results are shown in pages. "Next ›" loads more when it needs more items.
 * - Images load only near the screen. Video covers are grabbed one frame at a time, only for visible cards.
 * - Click a card to select / unselect it (Shift+click = range). Double-click opens a big preview.
 * - Hover a video card to play it with sound.
 * - Delete does what Grok's own library does: POST /rest/media/post/delete {id}, then
 *   DELETE /rest/assets-metadata/<assetId> (this one really removes the item). On other sites it can
 *   learn a delete request from one normal delete you make.
 * - Stores nothing in this file. Settings (card size, page size, hover sound) are kept in your
 *   browser's localStorage under "grokPicker.*". Cookies and auth headers are never saved.
 */
(() => {
  try { console.clear(); } catch (e) {} // start with a clean Console (old page errors are noise)
  // pasting again replaces a picker that is already open
  if (window.__grokPicker) { try { window.__grokPicker.close(); } catch (e) {} }

  const IMG_RE = /\.(jpe?g|png|webp|gif|avif|heic)(\?|#|$)/i;
  const VID_RE = /\.(mp4|webm|mov|m4v)(\?|#|$)/i;
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const MIN_IMG_SIDE = 120; // ignore small UI icons / avatars

  const ls = {
    get(k, d) { try { const v = localStorage.getItem('grokPicker.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('grokPicker.' + k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem('grokPicker.' + k); } catch (e) {} },
  };

  const items = new Map();      // key -> {url, type, name, key, poster}
  let order = [];               // keys in discovery order
  const selected = new Set();
  const coverImgKeys = new Set(); // images used as a video's cover (not listed separately)
  const deletedKeys = new Set();  // never re-add deleted items on rescan
  let filter = 'all';
  let page = 0;
  let pageSize = ls.get('pageSize', 96);
  let cardSize = ls.get('cardSize', 170);
  let hoverSound = ls.get('hoverSound', true);
  let endReached = false;
  let lastClicked = -1;
  let scanning = false;
  // Grok's own delete request (POST /rest/media/post/delete {"id": postId}); a learned one overrides it
  const IS_GROK = /(^|\.)grok\.com$/.test(location.hostname);
  const GROK_DELETE = {
    method: 'POST', url: location.origin + '/rest/media/post/delete', body: '{"id":"{{ID}}"}',
    headers: { 'content-type': 'application/json' }, shape: UUID_RE.source, fromEnd: 0, builtin: true,
  };
  let delTpl = ls.get('deleteTpl', null) || (IS_GROK ? GROK_DELETE : null);
  const postIds = new Map();   // media key -> Grok post id, read from Grok's own library responses

  try { performance.setResourceTimingBufferSize(10000); } catch (e) {}

  // ---------- collection ----------
  const keyOf = (u) => { try { const x = new URL(u, location.href); return x.origin + x.pathname; } catch (e) { return u; } };
  const abs = (u) => { try { return new URL(u, location.href).href; } catch (e) { return null; } };
  const nameOf = (u) => {
    try { const p = new URL(u).pathname.split('/').filter(Boolean); return decodeURIComponent(p[p.length - 1] || 'file'); }
    catch (e) { return 'file'; }
  };
  const okUrl = (u) => u && !u.startsWith('data:') && !u.startsWith('blob:') && !/\.svg(\?|#|$)/i.test(u);

  function add(u, type, poster) {
    u = u && abs(u);
    if (!okUrl(u)) return false;
    const k = keyOf(u);
    if (deletedKeys.has(k)) return false;
    if (type === 'image' && coverImgKeys.has(k)) return false;
    if (items.has(k)) {
      const it = items.get(k);
      if (poster && !it.poster) it.poster = poster;
      return false;
    }
    items.set(k, { url: u, type, name: nameOf(u), key: k, poster: poster || null });
    order.push(k);
    return true;
  }
  function removeItem(k) {
    if (!items.has(k)) return;
    try { if (typeof unloadPre === 'function') unloadPre(k); } catch (e) {}
    items.delete(k); selected.delete(k);
    order = order.filter((x) => x !== k);
  }
  function markCover(src) {
    const u = abs(src); if (!okUrl(u)) return null;
    const k = keyOf(u);
    coverImgKeys.add(k);
    if (items.has(k) && items.get(k).type === 'image') removeItem(k);
    return u;
  }
  // a video's cover: its poster, or the single image sitting in the same small card container
  function findPoster(v) {
    if (v.poster) return markCover(v.poster);
    let el = v.parentElement;
    for (let d = 0; el && d < 4; d++, el = el.parentElement) {
      if (el.querySelectorAll('video').length > 1) break;
      const imgs = [...el.querySelectorAll('img')].filter((i) => !i.closest('#__grok_picker_host'));
      if (imgs.length > 2) break;
      if (imgs.length) { const s = imgs[0].currentSrc || imgs[0].getAttribute('src'); if (s) return markCover(s); }
    }
    return null;
  }

  function scan() {
    if (apiMode) return 0;
    let added = 0;
    // walk images and videos together so the gallery keeps the page's order
    document.querySelectorAll('img, video').forEach((el) => {
      if (el.closest('#__grok_picker_host')) return;
      try {
        const src = el.currentSrc || el.getAttribute('src');
        if (src && okUrl(abs(src)) && !postIds.has(keyOf(abs(src)))) idsFromReact(el);
      } catch (e) {}
      if (el.tagName === 'VIDEO') {
        const srcs = [el.currentSrc, el.getAttribute('src'), ...[...el.querySelectorAll('source')].map((s) => s.getAttribute('src'))].filter(Boolean);
        if (!srcs.length) return;
        const poster = findPoster(el);
        srcs.forEach((s) => { if (add(s, 'video', poster)) added++; });
        return;
      }
      const s = el.currentSrc || el.getAttribute('src');
      if (!s) return;
      if (el.complete && el.naturalWidth && Math.min(el.naturalWidth, el.naturalHeight) < MIN_IMG_SIDE) return;
      if (add(s, VID_RE.test(s) ? 'video' : 'image')) added++;
    });
    performance.getEntriesByType('resource').forEach((e) => {
      const u = e.name;
      if (VID_RE.test(u)) { if (add(u, 'video')) added++; }
      else if (IMG_RE.test(u)) { if (add(u, 'image')) added++; }
    });
    if (added) endReached = false;
    return added;
  }

  function scrollContainer() {
    let best = document.scrollingElement || document.documentElement, bestH = best.scrollHeight - best.clientHeight;
    document.querySelectorAll('*').forEach((el) => {
      if (el.id === '__grok_picker_host') return;
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight - el.clientHeight > bestH) {
        best = el; bestH = el.scrollHeight - el.clientHeight;
      }
    });
    return best;
  }
  const shown = () => order.filter((k) => filter === 'all' || items.get(k).type === filter);

  // ---------- Grok library API ----------
  // GET /rest/assets?pageSize=..&pageToken=<nextPageToken>  ->  {assets:[{assetId, mimeType, key, auxKeys, createTime, isDeleted}], nextPageToken}
  const ASSET_HOST = 'https://assets.grok.com/';
  let apiMode = IS_GROK;   // switched off if the API doesn't answer
  let apiToken = null;     // next page token
  let apiStarted = false;
  const assetUrl = (key) => (key ? (/^https?:/.test(key) ? key : ASSET_HOST + key.replace(/^\//, '')) : null);
  function addAsset(a) {
    if (!a || a.isDeleted || !a.key) return false;
    const mt = String(a.mimeType || '');
    const type = mt.startsWith('video/') ? 'video' : mt.startsWith('image/') ? 'image' : null;
    if (!type) return false;
    const url = assetUrl(a.key);
    const aux = a.auxKeys || {};
    const preview = assetUrl(aux['preview-image-256'] || aux['preview-image'] || a.previewImageKey);
    const fresh = add(url, type, type === 'video' ? preview : null);
    const it = items.get(keyOf(url));
    if (!it) return false;
    it.assetId = a.assetId;
    if (type === 'image' && preview) it.thumb = preview; // small preview in the grid, full image in preview/download
    // readable unique file name: date_time_shortid.ext
    const ext = (a.key.match(/\.([a-z0-9]{2,5})$/i) || [, type === 'video' ? 'mp4' : 'jpg'])[1];
    const t = (a.createTime || '').replace(/\.\d+Z$/, '').replace('T', '_').replace(/:/g, '');
    it.name = `${t || 'grok'}_${String(a.assetId || '').slice(0, 8)}.${ext}`;
    return fresh;
  }
  async function loadAssetsPage() {
    const u = new URL('/rest/assets', location.origin);
    u.searchParams.set('pageSize', '100');
    if (apiToken) u.searchParams.set('pageToken', apiToken);
    u.searchParams.set('orderBy', 'ORDER_BY_CREATE_TIME');
    u.searchParams.set('sortDirection', 'SORT_DIRECTION_DESCENDING');
    u.searchParams.set('source', 'SOURCE_ANY');
    u.searchParams.set('isLatest', 'true');
    u.searchParams.set('includeImagineFiles', 'true');
    const res = await realFetch(u.href, { credentials: 'include', headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.assets)) throw new Error('unexpected answer');
    let n = 0;
    data.assets.forEach((a) => { if (addAsset(a)) n++; });
    const next = data.nextPageToken || null;
    if (!next || next === apiToken) endReached = true;
    apiToken = next;
    apiStarted = true;
    return n;
  }
  async function apiUntil(want, btn) {
    if (scanning) { scanning = false; return; }
    scanning = true;
    const job = busy('Loading library');
    const label = btn && btn.textContent;
    if (btn) btn.textContent = 'Stop';
    try {
      while (scanning && !endReached && shown().length < want) {
        await loadAssetsPage();
        ui.status.textContent = `Loading library… ${items.size} items`;
        job.set(`Loading library: ${items.size} items`);
        updateHeader();
      }
    } catch (e) {
      console.warn('[grok-picker] library API failed, falling back to page scanning:', e && e.message);
      if (!apiStarted) { apiMode = false; endReached = false; }
      flash('Library API failed — using page scanning instead', 4000);
    }
    job.done();
    scanning = false;
    if (btn) btn.textContent = label;
    if (!/failed/.test(ui.status.textContent)) ui.status.textContent = '';
  }

  // scroll the library until `want` filtered items are known (or the end is reached)
  async function scanUntil(want, btn) {
    if (apiMode) { await apiUntil(want, btn); if (apiMode) return; }
    if (scanning) { scanning = false; return; }
    scanning = true;
    const job = busy('Scanning the page');
    const label = btn && btn.textContent;
    if (btn) btn.textContent = 'Stop';
    const c = scrollContainer();
    let idle = 0;
    scan();
    while (scanning && shown().length < want && idle < 6) {
      const before = c.scrollTop;
      c.scrollBy(0, Math.max(300, c.clientHeight * 0.8));
      await new Promise((r) => setTimeout(r, 450));
      document.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch (e) {} });
      const n = scan();
      const atBottom = Math.abs(c.scrollTop - before) < 2 || c.scrollTop + c.clientHeight >= c.scrollHeight - 2;
      idle = n ? 0 : (atBottom ? idle + 1 : idle);
      ui.status.textContent = `Scanning… ${items.size} found`;
      updateHeader();
    }
    if (idle >= 6) endReached = true;
    job.done();
    scanning = false;
    if (btn) btn.textContent = label;
    ui.status.textContent = '';
  }

  // ---------- UI (shadow DOM so the page CSS cannot break it) ----------
  const host = document.createElement('div');
  host.id = '__grok_picker_host';
  const FULL = 'position:fixed;inset:0;z-index:2147483647;';
  const PILL = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
  host.style.cssText = FULL;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  :host{all:initial}
  *{box-sizing:border-box}
  .wrap{position:absolute;inset:0;background:#0e0e10;color:#e8e8ea;font:14px system-ui,sans-serif;display:flex;flex-direction:column}
  header{display:flex;flex-direction:column;gap:8px;padding:10px 14px;background:#17171a;border-bottom:1px solid #2a2a2f}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  h1{font-size:15px;margin:0 6px 0 0;font-weight:600}
  button,select{background:#2a2a30;color:#e8e8ea;border:1px solid #3a3a42;border-radius:8px;padding:6px 12px;cursor:pointer;font:inherit}
  button:hover{background:#34343c}
  button:disabled{opacity:.4;cursor:default}
  button.primary{background:#3b82f6;border-color:#3b82f6;color:#fff;font-weight:600}
  button.danger{background:#7f1d1d;border-color:#991b1b;color:#fff}
  button.danger:hover{background:#991b1b}
  button.on{background:#3b82f6;border-color:#3b82f6}
  label{display:flex;align-items:center;gap:6px;color:#9a9aa3}
  input[type=range]{width:120px;accent-color:#3b82f6}
  .sp{flex:1}
  .muted{color:#9a9aa3}
  .grid{--sz:170px;flex:1;overflow:auto;padding:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(var(--sz),1fr));gap:10px;align-content:start}
  .card{user-select:none;position:relative;aspect-ratio:1;background:#1c1c20;border:2px solid transparent;border-radius:10px;clip-path:inset(0 round 10px);cursor:pointer}
  .card.sel{border-color:#3b82f6}
  .card img,.card canvas,.card video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
  .card video{z-index:1}
  .card img.hq{z-index:1;opacity:0;transition:opacity .15s}
  .card img.hq.on{opacity:1}
  .ph{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:#8a8a94;font-size:12px;padding:8px;text-align:center;word-break:break-all}
  .play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font-size:30px;color:#fff;text-shadow:0 1px 6px rgba(0,0,0,.8);pointer-events:none;z-index:1}
  .card.playing .play{display:none}
  /* load state, no checkmarks (those would look like selection):
     video: dim ▶ = not loaded, spinner = loading, bright ▶ = ready; image: spinner while full quality loads, then "IMG · HQ" */
  .ld{position:absolute;left:8px;bottom:8px;width:20px;height:20px;border-radius:50%;z-index:3;display:none;pointer-events:none;
      border:3px solid rgba(255,255,255,.3);border-top-color:#fff;animation:gpspin .8s linear infinite;box-shadow:0 0 4px rgba(0,0,0,.6)}
  .card.loading .ld{display:block}
  .card.vid .ld{left:50%;top:50%;bottom:auto;width:32px;height:32px;margin:-16px 0 0 -16px;border-width:4px}
  .card.vid .play{opacity:.45;transition:opacity .2s}
  .card.vid.ready .play{opacity:1}
  .card.vid.loading .play{display:none}
  .card.img.ready .badge::after{content:' · HQ'}
  @keyframes gpspin{to{transform:rotate(360deg)}}
  /* activity indicator: idle = one slowly blinking dot; working = four dots orbiting, merging back when done */
  .act{position:absolute;left:14px;bottom:14px;width:34px;height:34px;border-radius:50%;background:rgba(39,39,42,.95);border:1px solid #71717a;box-shadow:0 4px 14px rgba(0,0,0,.6);z-index:7;cursor:default}
  .act::before{content:'';position:absolute;inset:0;border-radius:50%}
  .act i{position:absolute;left:50%;top:50%;width:6px;height:6px;margin:-3px 0 0 -3px;border-radius:50%;background:#fff;
         transition:transform .35s cubic-bezier(.4,0,.2,1);animation:gpblink 2.4s ease-in-out infinite}
  .act.work{animation:gpspin 1.4s linear infinite}
  .act.work i{animation:gppulse .9s ease-in-out infinite}
  .act.work i:nth-child(1){transform:translate(0,-8px)}
  .act.work i:nth-child(2){transform:translate(8px,0);animation-delay:.15s}
  .act.work i:nth-child(3){transform:translate(0,8px);animation-delay:.3s}
  .act.work i:nth-child(4){transform:translate(-8px,0);animation-delay:.45s}
  @keyframes gpblink{0%,100%{opacity:.35}50%{opacity:1}}
  @keyframes gppulse{0%,100%{opacity:.45;scale:.8}50%{opacity:1;scale:1.15}}
  .chk{position:absolute;top:6px;left:6px;width:24px;height:24px;border-radius:6px;background:rgba(0,0,0,.55);border:2px solid #fff;display:flex;align-items:center;justify-content:center;color:#fff;font-size:15px;z-index:3}
  .card.sel .chk{background:#3b82f6;border-color:#3b82f6}
  .acts{position:absolute;top:6px;right:6px;display:none;gap:4px;z-index:3}
  .card:hover .acts{display:flex}
  .acts button{width:30px;height:30px;padding:0;display:flex;align-items:center;justify-content:center;border:2px solid rgba(255,255,255,.9);border-radius:8px;color:#fff;box-shadow:0 2px 6px rgba(0,0,0,.6)}
  .acts .a-dl{background:#2563eb}.acts .a-dl:hover{background:#1d4ed8}
  .acts .a-sd{background:#7c3aed}.acts .a-sd:hover{background:#6d28d9}
  .acts .a-del{background:#dc2626}.acts .a-del:hover{background:#b91c1c}
  button.save-del{background:#7c3aed;border-color:#7c3aed;color:#fff;font-weight:600}
  button.save-del:hover{background:#6d28d9}
  .badge{position:absolute;right:6px;bottom:6px;background:rgba(0,0,0,.65);padding:1px 6px;border-radius:5px;font-size:11px;z-index:3}
  .bar{height:4px;background:#2a2a30;display:none}
  .bar i{display:block;height:100%;width:0;background:#3b82f6}
  .empty{padding:40px;text-align:center;color:#9a9aa3;grid-column:1/-1}
  .modal{position:absolute;inset:0;background:rgba(0,0,0,.92);display:none;flex-direction:column;z-index:5}
  .modal.show{display:flex}
  .mtop{display:flex;gap:8px;align-items:center;padding:10px 14px;flex-wrap:wrap}
  .mtop .name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .mbody{flex:1;display:flex;align-items:center;justify-content:center;min-height:0;position:relative}
  .mbody img,.mbody video{max-width:92vw;max-height:calc(100vh - 80px);object-fit:contain}
  .nav{position:absolute;top:50%;transform:translateY(-50%);font-size:26px;padding:10px 14px;background:rgba(40,40,46,.8)}
  .nav.l{left:12px}.nav.r{right:12px}
  a.lnk{color:#9ec1ff;text-decoration:none;padding:6px 8px}
  .dlg{position:absolute;inset:0;background:rgba(0,0,0,.7);display:none;align-items:center;justify-content:center;z-index:6}
  .dlg.show{display:flex}
  .dlg .box{background:#1c1c20;border:1px solid #33333a;border-radius:12px;padding:20px 22px;max-width:520px;max-height:calc(100vh - 40px);overflow:auto;line-height:1.5}
  .dlg .box.wide{max-width:860px}
  .cols{display:grid;grid-template-columns:1fr 1fr;gap:0 28px}
  @media (max-width:760px){.cols{grid-template-columns:1fr}}
  .dlg h2{margin:0 0 10px;font-size:16px}
  .dlg ol{padding-left:20px;margin:8px 0}
  .dlg .row{margin-top:14px;justify-content:flex-end}
  .pill{display:none;background:#3b82f6;color:#fff;border:none;border-radius:999px;padding:10px 16px;font:600 14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);cursor:pointer}
  .pill.show{display:block}
  .tip{position:fixed;z-index:10;pointer-events:none;background:#f4f4f5;color:#111;font:500 12px/1.3 system-ui,sans-serif;padding:6px 9px;border-radius:7px;box-shadow:0 4px 14px rgba(0,0,0,.5);max-width:280px;opacity:0;transition:opacity .12s}
  .tip.show{opacity:1}
  kbd{display:inline-block;min-width:18px;text-align:center;font:600 11px/1 ui-monospace,Menlo,Consolas,monospace;padding:3px 5px;border-radius:5px;background:#27272a;color:#fff;border:1px solid #52525b;margin-left:2px}
  .tip kbd{margin-left:6px}
  .keys{border-collapse:collapse;width:100%;margin:6px 0 4px}
  .keys td{padding:4px 8px 4px 0;vertical-align:top}
  .keys td:first-child{white-space:nowrap;width:1%}
  .keys h3{margin:10px 0 2px;font-size:13px;color:#9a9aa3;font-weight:600}
</style>
<button class="pill" id="pill">▦ Open picker</button>
<div class="wrap" id="wrap">
  <header>
    <div class="row">
      <h1>Grok library</h1>
      <button data-f="all" class="on">All</button><button data-f="image">Images</button><button data-f="video">Videos</button>
      <span class="muted" id="count"></span>
      <span class="sp"></span>
      <button id="prev">‹ Prev</button>
      <span id="pageinfo" class="muted"></span>
      <button id="next">Next ›</button>
      <select id="psize"><option>48</option><option>96</option><option>200</option><option>500</option></select>
      <label>Size <input type="range" id="size" min="90" max="420" step="10"></label>
      <button id="sound"></button>
      <button id="help">⌨</button>
      <button id="hide">✕</button>
    </div>
    <div class="row">
      <button id="scanall">Scan all</button>
      <button id="rescan">Rescan</button>
      <button id="selpage">Select page</button>
      <button id="selall">Select all</button>
      <button id="clear">Clear</button>
      <button id="copy">Copy URLs</button>
      <span class="sp"></span>
      <span class="muted" id="status"></span>
      <button id="del" class="danger" disabled>Delete selected (0)</button>
      <button id="sd" class="save-del" disabled>Save &amp; delete (0)</button>
      <button id="dl" class="primary" disabled>Download selected (0)</button>
    </div>
  </header>
  <div class="bar" id="bar"><i></i></div>
  <div class="grid" id="grid"></div>
  <div class="modal" id="modal">
    <div class="mtop">
      <span class="name" id="mname"></span><span class="muted" id="mpos"></span>
      <a class="lnk" id="mopen" target="_blank" rel="noopener">Open original</a>
      <button id="mframe">📷 Save frame</button>
      <button id="mdl" class="primary">⬇ Download</button>
      <button id="msd" class="save-del">⬇✕ Save &amp; delete</button>
      <button id="mdel" class="danger">✕ Delete</button>
      <button id="msel">Select</button><button id="mclose">Close (Esc)</button>
    </div>
    <div class="mbody" id="mbody"></div>
  </div>
  <div class="dlg" id="dlg"><div class="box" id="dlgbox"></div></div>
  <div class="act" id="act"><i></i><i></i><i></i><i></i></div>
  <div class="tip" id="tip"></div>
</div>`;

  const $ = (s) => root.querySelector(s);
  const ui = {
    grid: $('#grid'), count: $('#count'), status: $('#status'), dl: $('#dl'), del: $('#del'), sd: $('#sd'),
    bar: $('#bar'), modal: $('#modal'), mbody: $('#mbody'), pageinfo: $('#pageinfo'),
    prev: $('#prev'), next: $('#next'), wrap: $('#wrap'), pill: $('#pill'), dlg: $('#dlg'), dlgbox: $('#dlgbox'),
  };
  const flash = (t, ms = 2500) => { ui.status.textContent = t; clearTimeout(flash.t); flash.t = setTimeout(() => ui.status.textContent = '', ms); };

  // ---------- settings controls ----------
  const sizeIn = $('#size');
  sizeIn.value = cardSize; ui.grid.style.setProperty('--sz', cardSize + 'px');
  sizeIn.oninput = () => { cardSize = +sizeIn.value; ui.grid.style.setProperty('--sz', cardSize + 'px'); };
  sizeIn.onchange = () => ls.set('cardSize', cardSize);
  const psel = $('#psize'); psel.value = String(pageSize);
  psel.onchange = () => { const first = page * pageSize; pageSize = +psel.value; ls.set('pageSize', pageSize); page = Math.floor(first / pageSize); render(); };
  const soundBtn = $('#sound');
  const setSoundBtn = () => soundBtn.textContent = hoverSound ? '🔊 Hover sound' : '🔇 Hover sound';
  setSoundBtn();
  soundBtn.onclick = () => { hoverSound = !hoverSound; ls.set('hoverSound', hoverSound); setSoundBtn(); if (hoverV) hoverV.muted = !hoverSound; };

  // ---------- lazy loading ----------
  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      const im = en.target;
      if (en.isIntersecting) { if (!im.src) im.src = im.dataset.src; }
      else if (im.src) im.removeAttribute('src');
    });
  }, { root: ui.grid, rootMargin: '600px' });

  // video covers: grab one frame, only for cards near the screen, 2 at a time
  const covers = new Map();       // key -> dataURL string or <canvas>
  const canvasOrder = [];
  const wanted = new Set();
  const coverQ = [];
  let coverActive = 0;
  const coverIO = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      const k = en.target.dataset.k;
      if (en.isIntersecting) { if (!covers.has(k) && !wanted.has(k)) { wanted.add(k); coverQ.push(k); } }
      else wanted.delete(k);
    });
    pumpCovers();
  }, { root: ui.grid, rootMargin: '300px' });

  function pumpCovers() {
    while (coverActive < 2 && coverQ.length) {
      const k = coverQ.shift();
      if (!wanted.has(k) || covers.has(k) || !items.has(k)) continue;
      coverActive++;
      grabCover(k).finally(() => { coverActive--; wanted.delete(k); pumpCovers(); });
    }
  }
  function grabCover(k) {
    return new Promise((resolve) => {
      const it = items.get(k);
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      let done = false;
      const fin = () => {
        if (done) return; done = true; clearTimeout(t);
        v.removeAttribute('src'); v.load(); resolve();
      };
      const t = setTimeout(fin, 10000);
      const draw = () => {
        if (done) return;
        try {
          const w = 360, h = Math.max(1, Math.round(w * (v.videoHeight || 1) / (v.videoWidth || 1)));
          const c = document.createElement('canvas'); c.width = w; c.height = h;
          c.getContext('2d').drawImage(v, 0, 0, w, h);
          let out;
          try { out = c.toDataURL('image/jpeg', 0.75); } catch (e) { out = c; canvasOrder.push(k); } // cross-origin: keep the canvas itself
          covers.set(k, out);
          while (canvasOrder.length > 400) covers.delete(canvasOrder.shift());
          applyCover(k);
        } catch (e) {}
        fin();
      };
      v.addEventListener('loadeddata', () => {
        const target = Math.min(0.5, (v.duration || 1) / 4);
        if (target > 0.01) { v.addEventListener('seeked', draw, { once: true }); try { v.currentTime = target; } catch (e) { draw(); } }
        else draw();
      }, { once: true });
      v.addEventListener('error', fin, { once: true });
      v.src = it.url;
    });
  }
  function cardFor(k) { return ui.grid.querySelector(`.card[data-k="${CSS.escape(k)}"]`); }
  function applyCover(k) {
    const card = cardFor(k); if (!card) return;
    const cv = covers.get(k); if (!cv) return;
    const ph = card.querySelector('.ph'); if (ph) ph.remove();
    const old = card.querySelector('.cover'); if (old) old.remove();
    let el;
    if (typeof cv === 'string') { el = document.createElement('img'); el.src = cv; }
    else el = cv;
    el.classList.add('cover');
    card.prepend(el);
  }

  // ---------- render ----------
  const ICON_DL = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="M6 10l6 6 6-6"/><path d="M5 20h14"/></svg>';
  const ICON_X = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const ICON_SD = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v9"/><path d="M5 8l4 4 4-4"/><path d="M3 16h12"/><path d="M15 15l6 6M21 15l-6 6"/></svg>';
  const ACTS_HTML = `<button data-a="dl" class="a-dl">${ICON_DL}</button>`
    + `<button data-a="sd" class="a-sd">${ICON_SD}</button>`
    + `<button data-a="del" class="a-del">${ICON_X}</button>`;
  function pageCount() { return Math.max(1, Math.ceil(shown().length / pageSize)); }
  function updateHeader() {
    const list = shown();
    const imgs = order.filter((k) => items.get(k).type === 'image').length;
    ui.count.textContent = `${order.length} found (${imgs} img / ${order.length - imgs} vid)`;
    const pc = pageCount();
    ui.pageinfo.textContent = `Page ${page + 1} / ${pc}${endReached ? '' : '+'}`;
    ui.prev.disabled = page === 0;
    ui.next.disabled = endReached && page >= pc - 1;
    ui.next.textContent = (page >= pc - 1 && !endReached) ? 'Scan next ›' : 'Next ›';
    ui.dl.textContent = `Download selected (${selected.size})`;
    ui.dl.disabled = selected.size === 0;
    ui.sd.textContent = `Save & delete (${selected.size})`;
    ui.sd.disabled = selected.size === 0;
    ui.del.textContent = `Delete selected (${selected.size})`;
    ui.del.disabled = selected.size === 0;
    void list;
  }

  function render(keepScroll) {
    const top = ui.grid.scrollTop;
    stopHover();
    io.disconnect(); coverIO.disconnect(); visIO.disconnect(); visible.clear(); wanted.clear(); coverQ.length = 0;
    ui.grid.textContent = '';
    const list = shown();
    if (page > pageCount() - 1) page = pageCount() - 1;
    const start = page * pageSize;
    const slice = list.slice(start, start + pageSize);
    if (!slice.length) {
      const d = document.createElement('div'); d.className = 'empty';
      d.textContent = 'Nothing found yet. Press "Scan next ›" or "Scan all", or scroll the library page and press "Rescan".';
      ui.grid.appendChild(d);
    }
    const frag = document.createDocumentFragment();
    slice.forEach((k, j) => {
      const it = items.get(k);
      const c = document.createElement('div');
      const pe = pre.get(k);
      const st = it.type === 'video' ? (pe ? (pe.ready ? ' ready' : ' loading') : '') : (fullLoaded.has(k) ? ' ready' : '');
      c.className = 'card ' + (it.type === 'video' ? 'vid' : 'img') + st + (selected.has(k) ? ' sel' : '');
      c.dataset.k = k; c.dataset.i = start + j;
      if (it.type === 'image' || it.poster) {
        const im = document.createElement('img');
        im.dataset.src = it.type === 'image' ? (it.thumb || it.url) : it.poster; im.decoding = 'async'; im.alt = '';
        if (it.type === 'video') im.onerror = () => { im.remove(); it.poster = null; coverIO.observe(c); };
        else im.onerror = () => {
          // small preview missing: try the full image once, then show the file name
          if (it.thumb && im.dataset.src === it.thumb) { it.thumb = null; im.dataset.src = it.url; im.src = it.url; return; }
          im.remove(); const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = it.name; c.prepend(ph);
        };
        c.appendChild(im); io.observe(im);
      } else if (covers.has(k)) {
        // applied after insertion below
      } else {
        const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = it.name;
        c.appendChild(ph);
        coverIO.observe(c);
      }
      if (it.type === 'video') {
        const p = document.createElement('div'); p.className = 'play'; p.textContent = '▶'; c.appendChild(p);
        const d = document.createElement('div'); d.className = 'ld'; c.appendChild(d);
      }
      const chk = document.createElement('div'); chk.className = 'chk'; chk.textContent = selected.has(k) ? '✓' : '';
      const acts = document.createElement('div'); acts.className = 'acts';
      acts.innerHTML = ACTS_HTML;
      const b = document.createElement('div'); b.className = 'badge'; b.textContent = it.type === 'video' ? 'VIDEO' : 'IMG';
      c.append(chk, acts, b);
      frag.appendChild(c);
    });
    ui.grid.appendChild(frag);
    slice.forEach((k) => { if (covers.has(k) && !items.get(k).poster) applyCover(k); });
    ui.grid.querySelectorAll('.card').forEach((c) => { const it = items.get(c.dataset.k); if (it && it.type === 'video') visIO.observe(c); });
    ui.grid.scrollTop = keepScroll ? top : 0;
    updateHeader();
  }

  function setSel(k, on) {
    on ? selected.add(k) : selected.delete(k);
    const c = cardFor(k);
    if (c) { c.classList.toggle('sel', on); c.querySelector('.chk').textContent = on ? '✓' : ''; }
  }

  // ---------- grid interactions ----------
  ui.grid.addEventListener('click', (e) => {
    const card = e.target.closest('.card'); if (!card) return;
    const k = card.dataset.k, idx = +card.dataset.i;
    const act = e.target.closest('[data-a]');
    if (act) {
      e.stopPropagation();
      if (act.dataset.a === 'dl') downloadOne(items.get(k));
      else if (act.dataset.a === 'sd') saveAndDelete([items.get(k)]);
      else deleteItems([items.get(k)]);
      return;
    }
    // single click = select / unselect (Shift = range). A double click toggles twice (no change) and opens the preview.
    if (e.shiftKey && lastClicked >= 0) {
      const list = shown(), a = Math.min(lastClicked, idx), b = Math.max(lastClicked, idx);
      const on = !selected.has(k);
      for (let i = a; i <= b; i++) setSel(list[i], on);
    } else setSel(k, !selected.has(k));
    lastClicked = idx; updateHeader();
  });
  ui.grid.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.card'); if (!card || e.target.closest('[data-a]')) return;
    e.preventDefault();
    openPreview(+card.dataset.i);
  });

  // ---------- video preloading ----------
  // Videos visible on screen are preloaded top-down (first row first), 2 at a time, at most PRE_MAX kept.
  // Card dot: white spinner = loading, green check = ready to play on hover.
  const PRE_MAX = 12, PRE_CONC = 2;
  const pre = new Map();          // key -> {v, ready, t}
  const visible = new Set();
  let preActive = 0, preTimer = null, hoverKey = null;
  const visIO = new IntersectionObserver((entries) => {
    entries.forEach((en) => { const k = en.target.dataset.k; en.isIntersecting ? visible.add(k) : visible.delete(k); });
    schedulePreload();
  }, { root: ui.grid, threshold: 0.4 });
  function setDot(k, state) {
    const c = cardFor(k); if (!c) return;
    if (!c.querySelector('.ld')) { const d = document.createElement('div'); d.className = 'ld'; c.appendChild(d); }
    c.classList.toggle('loading', state === 'loading');
    c.classList.toggle('ready', state === 'ready');
  }
  function unloadPre(k) {
    const e = pre.get(k); if (!e) return;
    if (e.v.parentElement) return; // playing on hover right now
    e.v.pause(); e.v.removeAttribute('src'); e.v.load();
    pre.delete(k); setDot(k, null);
  }
  function evictPre() {
    if (pre.size <= PRE_MAX) return;
    // drop the oldest ones that are off screen first
    const cand = [...pre.entries()].filter(([k]) => k !== hoverKey).sort((a, b) => (visible.has(a[0]) - visible.has(b[0])) || (a[1].t - b[1].t));
    while (pre.size > PRE_MAX && cand.length) unloadPre(cand.shift()[0]);
  }
  function loadVideo(k) {
    const it = items.get(k); if (!it) return null;
    const v = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto';
    const e = { v, ready: false, t: Date.now() };
    pre.set(k, e); setDot(k, 'loading');
    preActive++;
    let finished = false;
    const fin = (ok) => {
      if (finished) return; finished = true; clearTimeout(to);
      preActive--;
      if (ok) { e.ready = true; setDot(k, 'ready'); }
      else if (!v.parentElement) { pre.delete(k); setDot(k, null); }
      schedulePreload();
    };
    v.addEventListener('canplaythrough', () => fin(true), { once: true });
    v.addEventListener('error', () => fin(false), { once: true });
    const to = setTimeout(() => fin(v.readyState >= 3), 30000);
    v.src = it.url;
    evictPre();
    return e;
  }
  function schedulePreload() {
    clearTimeout(preTimer);
    preTimer = setTimeout(() => {
      if (ui.wrap.style.display === 'none') return;
      // visible video cards in grid order = top row first
      const keys = [...ui.grid.querySelectorAll('.card')].map((c) => c.dataset.k)
        .filter((k) => visible.has(k) && items.get(k) && items.get(k).type === 'video' && !pre.has(k));
      for (const k of keys) {
        if (preActive >= PRE_CONC) break;
        if (pre.size >= PRE_MAX && ![...pre.keys()].some((x) => !visible.has(x) && x !== hoverKey)) break;
        loadVideo(k);
      }
    }, 150);
  }
  function clearPreloads() { [...pre.keys()].forEach(unloadPre); visible.clear(); }

  // hover preview for images: the full-quality image fades in over the small thumbnail
  const fullLoaded = new Set();
  let hoverImg = null;
  function hoverImage(card, it) {
    const k = it.key;
    stopHover.pending = k;
    hoverT = setTimeout(() => {
      stopHover.pending = null;
      const im = document.createElement('img');
      im.className = 'hq'; im.decoding = 'async'; im.alt = '';
      if (!fullLoaded.has(k)) setDot(k, 'loading');
      im.onload = () => { fullLoaded.add(k); if (im.isConnected) im.classList.add('on'); setDot(k, 'ready'); };
      im.onerror = () => { im.remove(); setDot(k, null); };
      im.src = it.url;
      card.appendChild(im); hoverImg = im;
    }, fullLoaded.has(k) ? 120 : 300);
  }

  // hover preview for videos: reuses the preloaded element, with sound
  let hoverT = null, hoverV = null;
  function stopHover() {
    clearTimeout(hoverT);
    if (hoverImg) {
      const im = hoverImg; hoverImg = null;
      if (!im.complete) { const c = im.closest('.card'); if (c) setDot(c.dataset.k, null); }
      im.removeAttribute('src'); im.remove();
    }
    if (hoverV) {
      const card = hoverV.parentElement; if (card) card.classList.remove('playing');
      hoverV.pause(); hoverV.muted = true;
      try { hoverV.currentTime = 0; } catch (e) {}
      hoverV.remove(); hoverV = null;
      const k = hoverKey; hoverKey = null;
      const e = k && pre.get(k);
      if (e && !e.ready && preActive === 0) { /* keep loading in the background */ }
      evictPre();
    }
  }
  ui.grid.addEventListener('mouseover', (e) => {
    const card = e.target.closest('.card');
    if (!card) { stopHover(); return; }
    if (hoverV && card.contains(hoverV)) return;
    if (hoverImg && card.contains(hoverImg)) return;
    if (hoverT && card.dataset.k === stopHover.pending) return;
    stopHover();
    const it = items.get(card.dataset.k);
    if (it && it.type === 'image' && it.thumb && it.thumb !== it.url) { hoverImage(card, it); return; }
    if (!it || it.type !== 'video') return;
    stopHover.pending = card.dataset.k;
    const ready = pre.get(it.key) && pre.get(it.key).ready;
    hoverT = setTimeout(() => {
      stopHover.pending = null;
      const e = pre.get(it.key) || loadVideo(it.key);
      if (!e) return;
      const v = e.v; e.t = Date.now();
      v.muted = !hoverSound;
      hoverKey = it.key;
      card.appendChild(v); card.classList.add('playing'); hoverV = v;
      v.play().catch((err) => {
        if (err && err.name === 'NotAllowedError' && !v.muted) {
          v.muted = true; v.play().catch(() => {});
          flash('Click anywhere in the picker once to allow sound');
        }
      });
    }, ready ? 120 : 300);
  });
  ui.grid.addEventListener('mouseleave', () => { stopHover.pending = null; stopHover(); });
  ui.grid.addEventListener('scroll', stopHover, { passive: true });

  // ---------- preview modal ----------
  let pIdx = -1;
  function clearModal() {
    const m = ui.mbody.querySelector('video,img');
    if (m) { if (m.tagName === 'VIDEO') { m.pause(); m.removeAttribute('src'); m.load(); } else m.removeAttribute('src'); }
    ui.mbody.textContent = '';
  }
  function openPreview(idx) {
    const list = shown(); if (idx < 0 || idx >= list.length) return;
    stopHover(); clearModal();
    pIdx = idx;
    const it = items.get(list[idx]);
    const el = document.createElement(it.type === 'video' ? 'video' : 'img');
    if (it.type === 'video') { el.controls = true; el.autoplay = true; el.loop = true; el.playsInline = true; el.preload = 'auto'; if (it.poster) el.poster = it.poster; }
    el.src = it.url;
    const l = document.createElement('button'); l.className = 'nav l'; l.textContent = '‹'; l.onclick = () => openPreview(pIdx - 1);
    const r = document.createElement('button'); r.className = 'nav r'; r.textContent = '›'; r.onclick = () => openPreview(pIdx + 1);
    ui.mbody.append(el, l, r);
    $('#mname').textContent = it.name; $('#mpos').textContent = `${idx + 1} / ${list.length}`;
    $('#mopen').href = it.url;
    $('#msel').textContent = selected.has(it.key) ? 'Deselect (Space)' : 'Select (Space)';
    $('#mframe').style.display = it.type === 'video' ? '' : 'none';
    ui.modal.classList.add('show');
  }
  function closePreview() {
    if (!ui.modal.classList.contains('show')) return;
    clearModal(); ui.modal.classList.remove('show');
    const p = Math.floor(pIdx / pageSize);
    pIdx = -1;
    if (p !== page && p >= 0) { page = p; render(); } else render(true);
  }
  const previewItem = () => items.get(shown()[pIdx]);
  function togglePreviewSel() {
    const it = previewItem(); if (!it) return;
    setSel(it.key, !selected.has(it.key)); updateHeader();
    $('#msel').textContent = selected.has(it.key) ? 'Deselect (Space)' : 'Select (Space)';
  }
  $('#msel').onclick = togglePreviewSel;
  $('#mclose').onclick = closePreview;
  $('#mdl').onclick = () => { const it = previewItem(); if (it) downloadOne(it); };
  // ---------- save current video frame ----------
  const once = (el, ev, ms = 15000) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), ms);
    el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
    el.addEventListener('error', () => { clearTimeout(t); rej(new Error('video error')); }, { once: true });
  });
  function frameBlob(v) {
    return new Promise((res, rej) => {
      try {
        const c = document.createElement('canvas');
        c.width = v.videoWidth; c.height = v.videoHeight;
        if (!c.width || !c.height) throw new Error('no frame yet');
        c.getContext('2d').drawImage(v, 0, 0);
        c.toBlob((b) => (b ? res(b) : rej(new Error('empty'))), 'image/png'); // throws if the canvas is cross-origin
      } catch (e) { rej(e); }
    });
  }
  const videoBlobs = new Map(); // key -> object URL of a downloaded copy (for cross-origin videos)
  async function localCopy(it) {
    if (videoBlobs.has(it.key)) return videoBlobs.get(it.key);
    // fresh request: a copy cached by the <video> element may lack the cross-origin header and get blocked
    const res = await realFetch(it.url, { credentials: 'include', cache: 'reload' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const u = URL.createObjectURL(await res.blob());
    videoBlobs.set(it.key, u);
    while (videoBlobs.size > 3) { const [k, old] = videoBlobs.entries().next().value; URL.revokeObjectURL(old); videoBlobs.delete(k); }
    return u;
  }
  async function saveFrame() {
    const it = previewItem(); const v = ui.mbody.querySelector('video');
    if (!it || !v || it.type !== 'video') return;
    const job = busy('Saving frame');
    try { await saveFrameInner(it, v); } finally { job.done(); }
  }
  async function saveFrameInner(it, v) {
    const t = v.currentTime;
    const name = `${it.name.replace(/\.[^.]+$/, '')}_${Math.round(t * 1000)}ms.png`;
    let blob = null;
    try { blob = await frameBlob(v); } catch (e) { blob = null; }
    if (!blob) {
      // the browser won't let a page copy pixels from another site's video: grab it from a downloaded copy
      flash('Grabbing frame…', 30000);
      try {
        const hv = document.createElement('video');
        hv.muted = true; hv.preload = 'auto'; hv.src = await localCopy(it);
        await once(hv, 'loadeddata');
        hv.currentTime = t; await once(hv, 'seeked');
        blob = await frameBlob(hv);
        hv.removeAttribute('src'); hv.load();
      } catch (e) { blob = null; }
    }
    if (!blob) { flash('Could not grab the frame', 4000); return; }
    await saveBlob(blob, name);
    flash(`Saved ${name}`, 4000);
  }
  $('#mframe').onclick = saveFrame;

  $('#msd').onclick = async () => {
    const it = previewItem(); if (!it) return;
    const idx = pIdx;
    const ok = await saveAndDelete([it]);
    if (ok) { const n = shown().length; if (n) openPreview(Math.min(idx, n - 1)); else closePreview(); }
  };
  $('#mdel').onclick = async () => {
    const it = previewItem(); if (!it) return;
    const idx = pIdx;
    const ok = await deleteItems([it]);
    if (ok) { const n = shown().length; if (n) openPreview(Math.min(idx, n - 1)); else closePreview(); }
  };
  ui.mbody.addEventListener('click', (e) => { if (e.target === ui.mbody) closePreview(); });

  function onKey(e) {
    if (!host.isConnected || ui.wrap.style.display === 'none') return;
    const target = (e.composedPath && e.composedPath()[0]) || e.target;
    const tag = target && target.tagName;
    if (ui.dlg.classList.contains('show')) {
      if (e.key === 'Escape' || e.key === '?') { closeDlg(); e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      if (e.key === 'Escape') { target.blur(); e.preventDefault(); e.stopPropagation(); }
      return;
    }
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    hideTip();
    if (ui.modal.classList.contains('show')) {
      if (k === 'Escape') closePreview();
      else if (k === 'ArrowLeft') openPreview(pIdx - 1);
      else if (k === 'ArrowRight') openPreview(pIdx + 1);
      else if (k === ' ' && tag !== 'VIDEO') togglePreviewSel();
      else if (k === 'f') saveFrame();
      else if (k === 'd') $('#mdl').click();
      else if (k === 's') $('#msd').click();
      else if (k === 'Delete' || k === 'Backspace') $('#mdel').click();
      else if (k === '?') showKeys();
      else return;
      e.preventDefault(); e.stopPropagation();
      return;
    }
    const sizeBy = (d) => { sizeIn.value = Math.max(+sizeIn.min, Math.min(+sizeIn.max, +sizeIn.value + d)); sizeIn.dispatchEvent(new Event('input')); sizeIn.dispatchEvent(new Event('change')); };
    if (k === 'Escape') hide();
    else if (k === 'ArrowLeft') ui.prev.click();
    else if (k === 'ArrowRight') ui.next.click();
    else if (k === '1' || k === '2' || k === '3') root.querySelectorAll('[data-f]')[+k - 1].click();
    else if (k === 'a') (e.shiftKey ? $('#selall') : $('#selpage')).click();
    else if (k === 'c') $('#clear').click();
    else if (k === 'd') ui.dl.click();
    else if (k === 's') ui.sd.click();
    else if (k === 'Delete' || k === 'Backspace') ui.del.click();
    else if (k === 'l') $('#scanall').click();
    else if (k === 'r') $('#rescan').click();
    else if (k === 'm') soundBtn.click();
    else if (k === '+' || k === '=') sizeBy(20);
    else if (k === '-' || k === '_') sizeBy(-20);
    else if (k === '?') showKeys();
    else return;
    e.preventDefault(); e.stopPropagation();
  }
  window.addEventListener('keydown', onKey, true);

  // ---------- tooltips (with a delay, so they don't flash while the cursor passes by) ----------
  // [what it does, key]
  const TIPS = {
    'f:all': ['Show everything', '1'], 'f:image': ['Show images only', '2'], 'f:video': ['Show videos only', '3'],
    prev: ['Previous page', '←'], next: ['Next page (loads more when needed)', '→'],
    psize: ['Items per page'], size: ['Card size', '− / +'], sound: ['Sound when hovering videos', 'M'],
    help: ['Keyboard shortcuts', '?'], hide: ['Hide the picker', 'Esc'],
    scanall: ['Load the whole library', 'L'], rescan: ['Reload the library from the start', 'R'],
    selpage: ['Select everything on this page', 'A'], selall: ['Select everything', 'Shift+A'],
    clear: ['Clear the selection', 'C'], copy: ['Copy the URLs of the selected items'],
    del: ['Delete the selected items from Grok', 'Delete'],
    sd: ['Download the selected items, then delete from Grok only what was saved', 'S'],
    dl: ['Download the selected items', 'D'],
    mframe: ['Save the current frame as PNG', 'F'], mdl: ['Download', 'D'], msd: ['Save & delete', 'S'],
    mdel: ['Delete from Grok', 'Delete'], msel: ['Select / deselect', 'Space'], mclose: ['Close the preview', 'Esc'],
    mopen: ['Open the original file in a new tab'], 'nav:l': ['Previous', '←'], 'nav:r': ['Next', '→'],
    'a:dl': ['Download'], 'a:sd': ['Save & delete: download, then delete from Grok'], 'a:del': ['Delete from Grok'],
    pill: ['Open the picker again'],
    act: () => [busyText() || 'Idle'],
  };
  const tipKey = (el) => (el.id && TIPS[el.id] && el.id) || (el.dataset && el.dataset.f && 'f:' + el.dataset.f)
    || (el.dataset && el.dataset.a && 'a:' + el.dataset.a)
    || (el.classList && el.classList.contains('nav') && (el.classList.contains('l') ? 'nav:l' : 'nav:r')) || null;
  const tipEl = $('#tip');
  let tipT = null, tipFor = null;
  function hideTip() { clearTimeout(tipT); tipFor = null; tipEl.classList.remove('show'); }
  function showTip(el) {
    let t = TIPS[tipKey(el)]; if (typeof t === 'function') t = t();
    const [text, key] = t;
    tipEl.textContent = text;
    if (key) { const k = document.createElement('kbd'); k.textContent = key; tipEl.appendChild(k); }
    const r = el.getBoundingClientRect();
    tipEl.style.left = '0px'; tipEl.style.top = '0px'; tipEl.classList.add('show');
    const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    let x = r.left + r.width / 2 - tw / 2, y = r.bottom + 8;
    if (y + th > innerHeight - 4) y = r.top - th - 8;
    x = Math.max(6, Math.min(x, innerWidth - tw - 6));
    tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
  }
  root.addEventListener('mouseover', (e) => {
    let el = e.target;
    while (el && el !== root && !tipKey(el)) el = el.parentElement || (el.parentNode !== root ? el.parentNode : null);
    if (!el || el === root || !tipKey(el)) { if (tipFor) hideTip(); return; }
    if (el === tipFor) return;
    hideTip(); tipFor = el;
    tipT = setTimeout(() => { if (tipFor === el && el.isConnected) showTip(el); }, 600);
  });
  root.addEventListener('mousedown', hideTip, true);

  // ---------- activity indicator ----------
  const actEl = $('#act');
  const busyJobs = new Map(); let busySeq = 0;
  function busyText() { return [...busyJobs.values()].join(' · '); }
  function refreshAct() {
    actEl.classList.toggle('work', busyJobs.size > 0);
    if (tipFor === actEl && tipEl.classList.contains('show')) showTip(actEl);
  }
  // const job = busy('Deleting…'); job.set('Deleting 2/5'); job.done();
  function busy(label) {
    const id = ++busySeq; busyJobs.set(id, label); refreshAct();
    return { set(l) { if (busyJobs.has(id)) { busyJobs.set(id, l); refreshAct(); } }, done() { busyJobs.delete(id); refreshAct(); } };
  }
  ui.grid.addEventListener('scroll', hideTip, { passive: true });

  // ---------- keyboard shortcuts list ----------
  function showKeys() {
    const row = (k, t) => `<tr><td>${k.split(' / ').map((x) => `<kbd>${x}</kbd>`).join(' ')}</td><td>${t}</td></tr>`;
    openDlg(`<h2>Keyboard shortcuts</h2>
      <div class="cols"><table class="keys">
        <tr><td colspan="2"><h3>Library</h3></td></tr>
        ${row('← / →', 'Previous / next page (loads more when needed)')}
        ${row('1 / 2 / 3', 'Show all / images / videos')}
        ${row('A', 'Select everything on this page')}
        ${row('Shift+A', 'Select everything')}
        ${row('C', 'Clear the selection')}
        ${row('D', 'Download selected')}
        ${row('S', 'Save & delete selected (download, then delete what was saved)')}
        ${row('Delete / Backspace', 'Delete selected from Grok')}
        ${row('L', 'Load the whole library')}
        ${row('R', 'Reload the library from the start')}
        ${row('− / +', 'Smaller / bigger cards')}
        ${row('M', 'Hover sound on / off')}
        ${row('?', 'This list')}
        ${row('Esc', 'Hide the picker')}
      </table><table class="keys">
        <tr><td colspan="2"><h3>Preview (double-click a card)</h3></td></tr>
        ${row('← / →', 'Previous / next item')}
        ${row('Space', 'Select / deselect')}
        ${row('F', 'Save the current video frame as PNG')}
        ${row('D', 'Download')}
        ${row('S', 'Save & delete')}
        ${row('Delete / Backspace', 'Delete from Grok')}
        ${row('Esc', 'Close the preview')}
        <tr><td colspan="2"><h3>Mouse</h3></td></tr>
        <tr><td>Click</td><td>Select / deselect a card</td></tr>
        <tr><td>Shift+click</td><td>Select a range</td></tr>
        <tr><td>Double-click</td><td>Open the preview</td></tr>
        <tr><td>Hover</td><td>Play a video / show an image in full quality</td></tr>
      </table></div>`, [['Close', 'primary', null]]);
    ui.dlgbox.classList.add('wide');
  }

  // ---------- dialog ----------
  function openDlg(html, buttons) {
    ui.dlgbox.classList.remove('wide');
    ui.dlgbox.innerHTML = html;
    const row = document.createElement('div'); row.className = 'row';
    buttons.forEach(([label, cls, fn]) => {
      const b = document.createElement('button'); b.textContent = label; if (cls) b.className = cls;
      b.onclick = () => { closeDlg(); fn && fn(); };
      row.appendChild(b);
    });
    ui.dlgbox.appendChild(row);
    ui.dlg.classList.add('show');
  }
  function closeDlg() { ui.dlg.classList.remove('show'); }

  // ---------- header actions ----------
  root.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => {
    filter = b.dataset.f; lastClicked = -1; page = 0;
    root.querySelectorAll('[data-f]').forEach((x) => x.classList.toggle('on', x === b));
    render();
  });
  ui.prev.onclick = () => { if (page > 0) { page--; render(); } };
  ui.next.onclick = async () => {
    if (scanning) { scanning = false; return; }
    const need = (page + 2) * pageSize;
    if (shown().length < need && !endReached) {
      ui.prev.disabled = true;
      await scanUntil(need, ui.next);
    }
    if (shown().length > (page + 1) * pageSize) page++;
    else if (endReached) flash('No more items in the library');
    render();
  };
  $('#scanall').onclick = async (e) => { await scanUntil(Infinity, e.currentTarget); render(true); flash(`${items.size} found`); };
  $('#selpage').onclick = () => { shown().slice(page * pageSize, (page + 1) * pageSize).forEach((k) => selected.add(k)); render(true); };
  $('#selall').onclick = () => { shown().forEach((k) => selected.add(k)); render(true); };
  $('#clear').onclick = () => { selected.clear(); render(true); };
  $('#rescan').onclick = async () => {
    if (apiMode) {
      const before = items.size; apiToken = null; endReached = false;
      await apiUntil((page + 1) * pageSize); render(true);
      flash(items.size > before ? `+${items.size - before} new` : 'no new items'); return;
    }
    const n = scan(); render(true); flash(n ? `+${n} new` : 'no new items');
  };
  $('#copy').onclick = async () => {
    const urls = (selected.size ? [...selected] : shown()).map((k) => items.get(k).url).join('\n');
    try { await navigator.clipboard.writeText(urls); flash('URLs copied'); }
    catch (e) { console.log('[grok-picker] URLs:\n' + urls); flash('Clipboard blocked — URLs printed in the Console'); }
  };

  // ---------- download ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const realFetch = window.fetch.bind(window);
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
  const safe = (n) => n.replace(/[\\/:*?"<>|]/g, '_');
  function fileName(it, res) {
    let name = safe(it.name);
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
      const ext = EXT[(res.headers.get('content-type') || '').split(';')[0]] || (it.type === 'video' ? 'mp4' : 'jpg');
      name += '.' + ext;
    }
    return name;
  }
  async function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    root.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  async function downloadOne(it, forDelete) {
    if (!it) return false;
    const job = busy(`Downloading ${it.name}`);
    try { return await downloadOneInner(it, forDelete); } finally { job.done(); }
  }
  async function downloadOneInner(it, forDelete) {
    flash(`Downloading ${it.name}…`, 60000);
    try {
      const res = await realFetch(it.url, { credentials: 'include', cache: 'reload' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await saveBlob(await res.blob(), fileName(it, res));
      flash('Downloaded');
      return true;
    } catch (e) {
      if (forDelete) { flash('Download failed — NOT deleted', 5000); return false; }
      flash('Download failed — opening it in a new tab instead', 4000);
      window.open(it.url, '_blank', 'noopener');
      return false;
    }
  }
  // save first, delete from Grok only what was saved
  async function saveAndDelete(list) {
    list = list.filter(Boolean);
    if (!list.length) return false;
    const saved = list.length === 1 ? ((await downloadOne(list[0], true)) ? list : []) : await downloadItems(list);
    if (!saved.length) return false;
    const ok = await deleteItems(saved);
    if (saved.length < list.length) ui.status.textContent += ` — ${list.length - saved.length} not saved, so not deleted`;
    return ok && saved.length === list.length;
  }

  ui.dl.onclick = async () => {
    const list = [...selected].map((k) => items.get(k)).filter(Boolean);
    if (!list.length) return;
    if (list.length === 1) return downloadOne(list[0]);
    await downloadItems(list);
  };
  ui.sd.onclick = () => saveAndDelete([...selected].map((k) => items.get(k)));

  async function downloadItems(list) {
    let dir = null;
    if (window.showDirectoryPicker) {
      try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); }
      catch (e) { if (e && e.name === 'AbortError') return []; dir = null; }
    }
    ui.dl.disabled = true; ui.sd.disabled = true;
    const used = new Set(), failed = [], saved = [];
    let done = 0;
    ui.bar.style.display = 'block';
    const job = busy(`Downloading 0/${list.length}`);
    const setP = () => { ui.bar.firstElementChild.style.width = (done / list.length * 100) + '%'; ui.status.textContent = `Downloading ${done}/${list.length}`; job.set(`Downloading ${done}/${list.length}`); };
    setP();
    const uniq = (n) => {
      if (!used.has(n)) { used.add(n); return n; }
      const dot = n.lastIndexOf('.'), base = dot > 0 ? n.slice(0, dot) : n, ext = dot > 0 ? n.slice(dot) : '';
      let i = 2; while (used.has(`${base}_${i}${ext}`)) i++;
      const r = `${base}_${i}${ext}`; used.add(r); return r;
    };
    let next = 0;
    async function worker() {
      while (next < list.length) {
        const it = list[next++];
        try {
          const res = await realFetch(it.url, { credentials: 'include', cache: 'reload' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const name = uniq(fileName(it, res));
          if (dir) {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await res.body.pipeTo(w);
          } else {
            await saveBlob(await res.blob(), name);
            await sleep(250);
          }
          saved.push(it);
        } catch (e) { failed.push(it); }
        done++; setP();
      }
    }
    // folder mode can go parallel; plain downloads stay sequential so the browser doesn't drop them
    await Promise.all(Array.from({ length: dir ? 3 : 1 }, worker));
    ui.bar.style.display = 'none';
    updateHeader();
    if (failed.length) {
      ui.status.textContent = `Done. ${failed.length} failed (blocked or expired)`;
      const urls = failed.map((f) => f.url).join('\n');
      console.warn('[grok-picker] failed URLs:\n' + urls);
      ui.status.textContent += ' — failed URLs are in the Console';
    } else ui.status.textContent = `Done. ${list.length} saved${dir ? ' to the folder' : ''}.`;
    job.done();
    return saved;
  }

  // ---------- delete (learned from one normal delete in Grok) ----------
  const idShape = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? UUID_RE.source : `[A-Za-z0-9_-]{${id.length}}`;
  const pathOf = (u) => { try { return new URL(u).pathname; } catch (e) { return u; } };
  function idsIn(path, shape) {
    return [...path.matchAll(new RegExp(`(?:^|[/._-])(${shape})(?=$|[/._-])`, 'gi'))].map((m) => m[1]);
  }
  let commonCache = { n: -1, set: new Set() };
  function commonIds() {
    if (commonCache.n === order.length) return commonCache.set;
    const cnt = new Map();
    order.forEach((k) => new Set(pathOf(k).match(UUID_RE) || []).forEach((u) => cnt.set(u, (cnt.get(u) || 0) + 1)));
    commonCache = { n: order.length, set: new Set([...cnt].filter(([, c]) => c > 6).map(([u]) => u)) };
    return commonCache.set;
  }
  function idFor(it) {
    if (!delTpl) return null;
    // items from Grok's library list carry their asset id: Grok's own UI deletes with exactly that id
    if (it.assetId) { it.idSrc = 'asset id'; return it.assetId; }
    const known = postIds.get(it.key) || (it.poster && postIds.get(keyOf(it.poster)));
    if (known) { it.idSrc = 'from Grok data'; return known; }
    // a video's URL folder is NOT its post id (Grok answers 404), and guessing could hit the parent image
    if (it.type === 'video') { it.idSrc = 'unknown'; return null; }
    it.idSrc = 'guessed from URL';
    const common = commonIds();
    const ids = idsIn(pathOf(it.url), delTpl.shape).filter((u) => !common.has(u));
    if (!ids.length) return null;
    return ids[Math.max(0, ids.length - 1 - Math.min(delTpl.fromEnd, ids.length - 1))];
  }
  // read post ids (and covers/items) from Grok's JSON responses: any object with an id and media URLs
  const isHttp = (v) => typeof v === 'string' && /^https?:\/\//.test(v);
  // a URL in a field named mediaUrl/url is the object's OWN media (strong); other URL fields (thumbnails,
  // links to related posts) are weak and never override a strong match
  const STRONG_FIELDS = /^(mediaurl|url|src)$/;
  const strongIds = new Set();
  function setId(u, id, strong) {
    const k = keyOf(u);
    if (strong) { postIds.set(k, id); strongIds.add(k); }
    else if (!strongIds.has(k) && !postIds.has(k)) postIds.set(k, id);
  }
  // ctx: {addItems, seen, budget}. JSON from Grok adds items; React props only map ids.
  function walkJson(o, depth, ctx) {
    ctx = ctx || { addItems: true, seen: new WeakSet(), budget: { n: 200000 } };
    if (!o || typeof o !== 'object' || depth > 8 || --ctx.budget.n < 0) return 0;
    if (ctx.seen.has(o)) return 0;
    ctx.seen.add(o);
    if (typeof Node !== 'undefined' && o instanceof Node) return 0;
    if (o.$$typeof) return 0; // React element
    let added = 0;
    if (Array.isArray(o)) { for (const x of o) added += walkJson(x, depth + 1, ctx); return added; }
    if (typeof o.id === 'string' && o.id.length >= 16) {
      const mt = String(o.mediaType || o.type || '').toLowerCase();
      let vid = null, img = null;
      for (const [f, v] of Object.entries(o)) {
        if (!isHttp(v)) continue;
        const lf = f.toLowerCase();
        // strong only if it's the object's own media and its type doesn't contradict (an image post can't own a video)
        const typeClash = (VID_RE.test(v) && mt.includes('image')) || (IMG_RE.test(v) && mt.includes('video'));
        setId(v, o.id, STRONG_FIELDS.test(lf) && !typeClash);
        if (VID_RE.test(v) || (lf.includes('video') && !lf.includes('thumb'))) vid = vid || v;
        else if (IMG_RE.test(v) || lf.includes('thumb') || lf.includes('image')) { if (!img || lf.includes('thumb')) img = img || v; }
        else if (lf.includes('media') && mt.includes('video')) vid = vid || v;
        else if (lf.includes('media') && mt.includes('image')) img = img || v;
      }
      if (ctx.addItems) {
        if (vid) { if (add(vid, 'video', img)) added++; if (img) markCover(img); }
        else if (img && (mt.includes('image') || IMG_RE.test(img))) { if (add(img, 'image')) added++; }
      }
    }
    for (const [f, v] of Object.entries(o)) {
      if (!v || typeof v !== 'object' || f === 'children' || f === '_owner' || f === 'ref') continue;
      added += walkJson(v, depth + 1, ctx);
    }
    return added;
  }
  // Grok's page is React: the props of a media element's ancestors hold the post object with its id
  function idsFromReact(el) {
    const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fk) return;
    const ctx = { addItems: false, seen: new WeakSet(), budget: { n: 4000 } };
    let f = el[fk];
    for (let d = 0; f && d < 30; d++, f = f.return) {
      const props = f.memoizedProps;
      if (props && typeof props === 'object') { try { walkJson(props, 0, ctx); } catch (e) {} }
    }
  }
  function onJson(url, data) {
    if (!/\/rest\/|\/api\//.test(url)) return;
    try { if (walkJson(data, 0, null) && host.isConnected && ui.wrap.style.display !== 'none') updateHeader(); } catch (e) {}
  }
  function headersObj(h) {
    const o = {};
    if (!h) return o;
    try {
      if (h instanceof Headers) h.forEach((v, k) => { o[k] = v; });
      else if (Array.isArray(h)) h.forEach(([k, v]) => { o[k] = v; });
      else Object.assign(o, h);
    } catch (e) {}
    const safeH = {};
    Object.entries(o).forEach(([k, v]) => { if (/^(content-type|accept)$/i.test(k)) safeH[k.toLowerCase()] = v; });
    return safeH;
  }
  // a captured request is a delete if it is a DELETE, or a POST/PUT/PATCH that says delete/remove/trash
  function learnCandidate(method, url, body, headers) {
    method = (method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
    if (body != null && typeof body !== 'string') return null;
    const text = (url || '') + ' ' + (body || '');
    if (method !== 'DELETE' && !/delete|remove|trash/i.test(text)) return null;
    const tokens = [...new Set(text.match(/[A-Za-z0-9_-]{16,}/g) || [])];
    for (const tok of tokens) {
      for (const k of order) {
        const it = items.get(k);
        const shape = idShape(tok);
        const ids = idsIn(pathOf(it.url), shape);
        const pos = ids.indexOf(tok);
        if (pos === -1) continue;
        const absUrl = abs(url);
        return {
          tpl: {
            method, url: absUrl.split(tok).join('{{ID}}'), body: body == null ? null : body.split(tok).join('{{ID}}'),
            headers: headersObj(headers), shape, fromEnd: ids.length - 1 - pos, learnedAt: Date.now(),
          },
          key: k,
        };
      }
    }
    const one = (body || '').match(UUID_RE);
    if (one && new Set(one).size === 1) {
      const tok = one[0];
      return { tpl: { method, url: abs(url), body: body.split(tok).join('{{ID}}'), headers: headersObj(headers), shape: UUID_RE.source, fromEnd: 0, learnedAt: Date.now() }, key: null };
    }
    return null;
  }
  function onLearned(cand) {
    delTpl = cand.tpl; ls.set('deleteTpl', delTpl);
    if (cand.key) { deletedKeys.add(cand.key); removeItem(cand.key); }
    console.info('[grok-picker] learned delete request:', delTpl.method, delTpl.url);
    if (host.isConnected) { if (ui.wrap.style.display !== 'none') render(true); else ui.pill.textContent = '✓ Delete learned — open picker'; flash('Delete learned ✓'); }
  }
  let replaying = false;
  // watch fetch + XHR for the user's own delete (never changes the requests)
  const origFetch = window.fetch;
  const hookedFetch = function (input, init) {
    let cand = null;
    if (!replaying) {
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        const method = (init && init.method) || (input && input.method) || 'GET';
        cand = learnCandidate(method, url, init && init.body, (init && init.headers) || (input && input.headers));
      } catch (e) {}
    }
    const p = origFetch.apply(this, arguments);
    if (cand) p.then((r) => { if (r && r.ok) onLearned(cand); }).catch(() => {});
    p.then((r) => {
      if (!r || !r.ok || !/json/.test(r.headers.get('content-type') || '')) return;
      r.clone().json().then((d) => onJson(r.url, d)).catch(() => {});
    }).catch(() => {});
    return p;
  };
  window.fetch = hookedFetch;
  const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send, XH = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (m, u) { this.__gp = { m, u, h: {} }; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (this.__gp) this.__gp.h[k] = v; return XH.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__gp && !replaying) {
      try {
        const cand = learnCandidate(this.__gp.m, this.__gp.u, body == null ? null : body, this.__gp.h);
        if (cand) this.addEventListener('load', () => { if (this.status >= 200 && this.status < 300) onLearned(cand); });
      } catch (e) {}
    }
    if (this.__gp) this.addEventListener('load', () => {
      try {
        const d = this.responseType === 'json' ? this.response : ((this.responseType === '' || this.responseType === 'text') ? JSON.parse(this.responseText) : null);
        if (d) onJson(String(this.responseURL || this.__gp.u), d);
      } catch (e) {}
    });
    return XS.apply(this, arguments);
  };
  function unhook() {
    if (window.fetch === hookedFetch) window.fetch = origFetch;
    XMLHttpRequest.prototype.open = XO; XMLHttpRequest.prototype.send = XS; XMLHttpRequest.prototype.setRequestHeader = XH;
  }

  function showLearnHelp() {
    openDlg(`<h2>Teach the picker how Grok deletes</h2>
      <div>The picker doesn't know Grok's delete request yet. Do this once:</div>
      <ol><li>Press <b>Hide picker</b>.</li>
      <li>In Grok, delete <b>one</b> item the normal way (one you want gone anyway).</li>
      <li>The button in the corner turns into <b>✓ Delete learned</b>. Click it and use Delete as usual.</li></ol>
      <div class="muted">If nothing changes after deleting, scroll the library so that item was scanned first, then try with another item.</div>`,
      [['Cancel', '', null], ['Hide picker', 'primary', hide]]);
  }
  function showDelInfo() {
    openDlg(`<h2>Learned delete request</h2>
      <div class="muted" style="word-break:break-all">${delTpl.builtin ? '(built-in) ' : ''}${delTpl.method} ${delTpl.url.replace(/</g, '&lt;')}</div>
      <div class="muted">Post ids read from Grok: ${postIds.size}</div>`,
      [['Forget it', 'danger', () => { ls.del('deleteTpl'); delTpl = IS_GROK ? GROK_DELETE : null; flash('Forgotten. Delete one item in Grok to learn again.'); }], ['OK', 'primary', null]]);
  }
  ui.del.addEventListener('contextmenu', (e) => { if (delTpl) { e.preventDefault(); showDelInfo(); } });

  function freshHeaders(h) {
    const o = {};
    Object.entries(h || {}).forEach(([k, v]) => { if (!/^(sentry-trace|baggage|cookie|content-length)$/i.test(k)) o[k] = v; });
    if (IS_GROK || Object.keys(o).some((k) => /x-xai-request-id/i.test(k))) {
      Object.keys(o).forEach((k) => { if (/x-xai-request-id/i.test(k)) delete o[k]; });
      try { o['x-xai-request-id'] = crypto.randomUUID(); } catch (e) {}
    }
    return o;
  }
  async function deleteItems(list) {
    list = list.filter((it) => it && !it.deleting);   // ignore double clicks
    if (!list.length) return false;
    if (!delTpl) { showLearnHelp(); return false; }
    list.forEach((it) => { it.deleting = true; });
    try { scan(); } catch (e) {}
    const noId = list.filter((it) => !idFor(it));
    const work = list.filter((it) => idFor(it));
    let done = 0; const failed = [...noId];
    ui.bar.style.display = 'block'; ui.del.disabled = true;
    const job = busy(`Deleting 0/${work.length}`);
    replaying = true;
    for (const it of work) {
      const id = idFor(it);
      try {
        let res;
        if (IS_GROK && it.assetId) {
          // exactly what Grok's own library does:
          // 1) POST /rest/media/post/delete {id}  — removes a linked post if there is one (404 "not found" is normal)
          // 2) DELETE /rest/assets-metadata/<assetId> — actually removes the item; only this one decides success
          try {
            await origFetch.call(window, location.origin + '/rest/media/post/delete', {
              method: 'POST', credentials: 'include', headers: freshHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ id }),
            });
          } catch (e2) {}
          res = await origFetch.call(window, location.origin + '/rest/assets-metadata/' + encodeURIComponent(id), {
            method: 'DELETE', credentials: 'include', headers: freshHeaders({}),
          });
        } else {
          res = await origFetch.call(window, delTpl.url.split('{{ID}}').join(encodeURIComponent(id)), {
            method: delTpl.method, headers: freshHeaders(delTpl.headers), credentials: 'include',
            body: delTpl.body == null ? undefined : delTpl.body.split('{{ID}}').join(id),
          });
        }
        if (!res.ok) {
          let txt = ''; try { txt = (await res.text()).slice(0, 200); } catch (e2) {}
          throw new Error('HTTP ' + res.status + (txt ? ' ' + txt : ''));
        }
        deletedKeys.add(it.key); removeItem(it.key);
      } catch (e) { it.err = (e && e.message) || String(e); failed.push(it); }
      done++;
      ui.bar.firstElementChild.style.width = (done / work.length * 100) + '%';
      ui.status.textContent = `Deleting ${done}/${work.length}`;
      job.set(`Deleting ${done}/${work.length}`);
      await sleep(150);
    }
    replaying = false;
    list.forEach((it) => { it.deleting = false; });
    ui.bar.style.display = 'none';
    render(true);
    if (failed.length) {
      ui.status.textContent = `${list.length - failed.length} deleted, ${failed.length} failed`;
      console.warn('[grok-picker] delete failed for:\n' + failed.map((f) => `[${f.type}, id ${f.idSrc || 'unknown'}] ${f.url}  ->  ${f.err || 'post id not seen in Grok data yet (press "Scan all" with the picker open, then retry)'}`).join('\n'));
      console.info('[grok-picker] debug:', JSON.stringify(window.__grokPicker.debug()));
      if (noId.length) ui.status.textContent += ` (${noId.length} skipped: post id unknown — press "Scan all" and retry)`;
      if (failed.length === list.length && !list.some((it) => it.assetId)) ui.status.textContent += ' — right-click "Delete selected" to reset the delete request';
      else ui.status.textContent += ' — see Console';
    } else { flash(`${list.length} deleted`); }
    if (noId.length) console.warn('[grok-picker] no post id found for:\n' + noId.map((f) => f.url).join('\n'));
    job.done();
    return failed.length === 0;
  }
  ui.del.onclick = () => {
    if (!selected.size) return;
    if (!delTpl) { showLearnHelp(); return; }
    deleteItems([...selected].map((k) => items.get(k)));
  };

  // ---------- lifecycle ----------
  function show() {
    document.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch (e) {} });
    host.style.cssText = FULL;
    ui.wrap.style.display = ''; ui.pill.classList.remove('show');
    scan(); render(true);
    if (apiMode && !apiStarted && !scanning) apiUntil(pageSize).then(() => render(true));
  }
  function hide() {
    stopHover(); clearModal(); ui.modal.classList.remove('show'); closeDlg(); hideTip();
    io.disconnect(); coverIO.disconnect(); visIO.disconnect(); clearPreloads();
    ui.grid.querySelectorAll('img').forEach((i) => i.removeAttribute('src'));
    ui.wrap.style.display = 'none'; host.style.cssText = PILL;
    ui.pill.textContent = '▦ Open picker'; ui.pill.classList.add('show');
  }
  function open() { if (!host.isConnected) document.documentElement.appendChild(host); show(); }
  function close() { hide(); unhook(); window.removeEventListener('keydown', onKey, true); host.remove(); delete window.__grokPicker; }
  $('#hide').onclick = hide;
  $('#help').onclick = showKeys;
  ui.pill.onclick = show;

  window.__grokPicker = {
    open, close, items, selected, scan, postIds,
    // for bug reports: counts only, no URLs or ids
    debug() {
      const vids = order.filter((k) => items.get(k).type === 'video');
      return {
        mode: apiMode ? 'grok library list' : 'page scanning', allLoaded: endReached,
        items: order.length, videos: vids.length, withAssetId: order.filter((k) => items.get(k).assetId).length,
        postIdsKnown: postIds.size, busy: busyText() || 'idle',
      };
    },
  };
  open();
})();
