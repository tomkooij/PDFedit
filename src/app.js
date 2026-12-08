(function () {
  'use strict';

  // ---------- pdf.js setup (worker is embedded in the page, so it works offline / from file://) ----------
  const workerEl = document.getElementById('pdfjs-worker-src');
  if (workerEl) {
    const blob = new Blob([workerEl.textContent], { type: 'text/javascript' });
    pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
  }
  const { PDFDocument } = PDFLib;

  // ---------- state ----------
  const state = {
    fileName: '',
    bytes: null,        // Uint8Array of the original file
    pdf: null,          // pdf.js document
    pageCount: 0,
    sizes: [],          // [{w,h}] in PDF points, as displayed (rotation applied)
    selected: new Set(),
    redactions: [],     // per page: [{x,y,w,h}] normalized 0..1
    lastClicked: null,
    encrypted: false,   // pdf-lib cannot copy pages -> rasterize everything
    dirty: false,       // redactions changed since last download
  };

  const $ = (id) => document.getElementById(id);
  const grid = $('grid');

  // ---------- loading ----------
  $('fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) openFile(f);
    e.target.value = '';
  });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('dragShade').hidden = false; } });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dragShade').hidden = true; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0; $('dragShade').hidden = true;
    const f = [...(e.dataTransfer.files || [])].find((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    if (f) openFile(f); else if (e.dataTransfer.files.length) alert('Dat is geen PDF-bestand.');
  });
  function hasFiles(e) { return e.dataTransfer && [...e.dataTransfer.types].includes('Files'); }

  async function openFile(file) {
    if (state.dirty &&
        !confirm('Je hebt weglakkingen die nog niet zijn gedownload. Toch een nieuwe PDF openen?')) return;
    showBusy('PDF openen…');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const task = pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false });
      task.onPassword = (cb, reason) => {
        const pw = prompt(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
          ? 'Onjuist wachtwoord. Probeer opnieuw:' : 'Deze PDF is beveiligd. Wachtwoord:');
        if (pw === null) { task.destroy(); } else cb(pw);
      };
      const pdf = await task.promise;

      // Only pdf.js reads the file now (in its worker). pdf-lib is loaded at download time only.
      let encrypted = false;
      try { encrypted = !!(await pdf.getMetadata()).info.EncryptFilterName; } catch (e) { /* ignore */ }

      if (state.pdf) state.pdf.destroy();
      Object.assign(state, {
        fileName: file.name.replace(/\.pdf$/i, ''),
        bytes, pdf, pageCount: pdf.numPages, sizes: [], selected: new Set(),
        redactions: Array.from({ length: pdf.numPages }, () => []), lastClicked: null, encrypted, dirty: false,
      });
      for (let i = 1; i <= pdf.numPages; i++) {
        if (i % 10 === 1) setBusyText(`Pagina's inlezen… ${i}/${pdf.numPages}`);
        const vp = (await pdf.getPage(i)).getViewport({ scale: 1 });
        state.sizes.push({ w: vp.width, h: vp.height });
      }
      $('fileInfo').textContent = `${file.name} — ${pdf.numPages} pagina${pdf.numPages === 1 ? '' : "'s"}` +
        (encrypted ? ' — beveiligd: alle pagina\'s worden bij downloaden als afbeelding opgeslagen' : '');
      $('dropZone').hidden = true;
      $('workspace').hidden = false;
      history.length = 0;
      view.current = 0;
      buildGrid();
      buildViewer();
      setMode('grid');
      updateSelectionUI();
    } catch (err) {
      console.error(err);
      if (err && err.name !== 'PasswordException') alert('Kon deze PDF niet openen:\n' + (err.message || err));
    } finally {
      hideBusy();
    }
  }

  // ---------- thumbnail grid ----------
  const THUMB_W = 160;
  const THUMB_CONCURRENCY = 2; // scans are heavy: never decode many pages at once
  let thumbObserver = null;
  const thumbs = { wanted: new Set(), done: new Set(), active: 0, gen: 0 };

  function buildGrid() {
    if (thumbObserver) thumbObserver.disconnect();
    grid.innerHTML = '';
    thumbs.wanted.clear(); thumbs.done.clear(); thumbs.active = 0; thumbs.gen++;
    thumbObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const i = +en.target.dataset.i;
        if (thumbs.done.has(i)) continue;
        en.isIntersecting ? thumbs.wanted.add(i) : thumbs.wanted.delete(i); // skip pages scrolled past
      }
      pumpThumbs();
    }, { root: $('main'), rootMargin: '300px' });

    for (let i = 0; i < state.pageCount; i++) {
      const { w, h } = state.sizes[i];
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.i = i;
      card.innerHTML = `
        <div class="thumb" style="width:${THUMB_W}px;height:${Math.round(THUMB_W * h / w)}px"></div>
        <div class="card-foot">
          <span class="pnum"><input type="checkbox" tabindex="-1"> ${i + 1}</span>
          <span class="badge" hidden></span>
          <button class="edit-btn" title="Groot openen om vlakken weg te lakken">✎</button>
        </div>`;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.edit-btn')) { view.fit = 'page'; setMode('viewer', i); return; }
        toggleSelect(i, e.shiftKey);
      });
      card.addEventListener('dblclick', (e) => { if (!e.target.closest('.card-foot')) { view.fit = 'page'; setMode('viewer', i); } });
      grid.appendChild(card);
      thumbObserver.observe(card);
      drawThumbRedactions(i);
    }
  }

  function pumpThumbs() {
    while (thumbs.active < THUMB_CONCURRENCY && thumbs.wanted.size) {
      const i = Math.min(...thumbs.wanted); // top of the screen first
      thumbs.wanted.delete(i);
      thumbs.done.add(i);
      thumbs.active++;
      const gen = thumbs.gen;
      renderThumb(i).catch((e) => console.warn('Miniatuur mislukt', i + 1, e)).finally(() => {
        if (gen !== thumbs.gen) return; // a new file was opened meanwhile
        thumbs.active--;
        if (grid.children[i]) thumbObserver.unobserve(grid.children[i]);
        pumpThumbs();
      });
    }
  }

  async function renderThumb(i) {
    const card = grid.children[i];
    if (!card || !state.pdf) return;
    const pdf = state.pdf;
    const page = await pdf.getPage(i + 1);
    const base = page.getViewport({ scale: 1 });
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: (THUMB_W / base.width) * dpr });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    try {
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    } finally {
      page.cleanup(); // drop the decoded full-resolution scan from memory
    }
    if (pdf !== state.pdf) return; // a new file was opened meanwhile
    card.querySelector('.thumb').prepend(canvas);
  }

  function drawThumbRedactions(i) {
    const card = grid.children[i];
    if (!card) return;
    const thumb = card.querySelector('.thumb');
    thumb.querySelectorAll('.r').forEach((n) => n.remove());
    for (const r of state.redactions[i]) thumb.appendChild(rectEl(r));
    const badge = card.querySelector('.badge');
    const n = state.redactions[i].length;
    badge.hidden = !n;
    badge.textContent = `${n} vlak${n === 1 ? '' : 'ken'}`;
  }

  function rectEl(r) {
    const d = document.createElement('div');
    d.className = 'r';
    Object.assign(d.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' });
    return d;
  }

  // ---------- selection ----------
  function toggleSelect(i, shift) {
    if (shift && state.lastClicked !== null) {
      const on = !state.selected.has(i) || state.selected.has(state.lastClicked);
      const [a, b] = [Math.min(i, state.lastClicked), Math.max(i, state.lastClicked)];
      for (let k = a; k <= b; k++) on ? state.selected.add(k) : state.selected.delete(k);
    } else {
      state.selected.has(i) ? state.selected.delete(i) : state.selected.add(i);
    }
    state.lastClicked = i;
    updateSelectionUI();
  }

  function updateSelectionUI() {
    [...grid.children].forEach((card, i) => {
      const on = state.selected.has(i);
      card.classList.toggle('selected', on);
      card.querySelector('input').checked = on;
    });
    [...viewer.children].forEach((el, i) => {
      const on = state.selected.has(i);
      el.classList.toggle('selected', on);
      el.querySelector('input').checked = on;
    });
    const n = state.selected.size;
    $('selCount').textContent = n ? `${n} van ${state.pageCount} geselecteerd` : 'niets geselecteerd';
    $('dlSel').disabled = !n;
  }

  $('selAll').onclick = () => { for (let i = 0; i < state.pageCount; i++) state.selected.add(i); updateSelectionUI(); };
  $('selNone').onclick = () => { state.selected.clear(); updateSelectionUI(); };
  $('rangeBtn').onclick = applyRange;
  $('rangeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyRange(); });

  function applyRange() {
    const txt = $('rangeInput').value.trim();
    if (!txt) return;
    const set = new Set();
    for (const part of txt.split(/[,; ]+/).filter(Boolean)) {
      const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
      let a, b;
      if (m) { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : state.pageCount; }
      else if (/^\d+$/.test(part)) { a = b = +part; }
      else { alert(`Kan "${part}" niet lezen. Gebruik bijvoorbeeld: 1-3, 7, 9-`); return; }
      if (a > b) [a, b] = [b, a];
      for (let k = Math.max(1, a); k <= Math.min(state.pageCount, b); k++) set.add(k - 1);
    }
    state.selected = set;
    updateSelectionUI();
  }

  // ---------- redactions: shared by overview and viewer ----------
  const history = []; // undo stack: { page, rects }

  function setRects(i, rects) {
    history.push({ page: i, rects: state.redactions[i] });
    state.redactions[i] = rects;
    state.dirty = true;
    refreshRects(i);
  }
  function refreshRects(i) { drawThumbRedactions(i); drawViewerRects(i); }
  function undo() {
    const h = history.pop();
    if (!h) return;
    state.redactions[h.page] = h.rects;
    state.dirty = true;
    refreshRects(h.page);
    if (view.mode === 'viewer') scrollToPage(h.page, true);
  }

  const clamp = (v) => Math.min(1, Math.max(0, v));
  function attachDrawing(overlay, i) {
    let start = null, draft = null;
    const rel = (e) => {
      const b = overlay.getBoundingClientRect();
      return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) };
    };
    const rectFrom = (p) => ({ x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) });
    const place = (el, r) => Object.assign(el.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' });
    overlay.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.x')) return;
      e.preventDefault();
      overlay.setPointerCapture(e.pointerId);
      start = rel(e);
      draft = document.createElement('div');
      draft.className = 'r draft';
      overlay.appendChild(draft);
      place(draft, rectFrom(start));
    });
    overlay.addEventListener('pointermove', (e) => { if (start) place(draft, rectFrom(rel(e))); });
    overlay.addEventListener('pointerup', (e) => {
      if (!start) return;
      const r = rectFrom(rel(e));
      start = null; draft.remove(); draft = null;
      const b = overlay.getBoundingClientRect();
      if (r.w * b.width < 4 || r.h * b.height < 4) return; // just a click
      setRects(i, [...state.redactions[i], r]);
    });
    overlay.addEventListener('pointercancel', () => { if (draft) draft.remove(); start = draft = null; });
  }

  function drawEditableRects(overlay, i) {
    overlay.querySelectorAll('.r:not(.draft)').forEach((n) => n.remove());
    state.redactions[i].forEach((r, idx) => {
      const d = rectEl(r);
      const x = document.createElement('button');
      x.className = 'x'; x.textContent = '×'; x.title = 'Vlak verwijderen';
      x.addEventListener('click', () => setRects(i, state.redactions[i].filter((_, k) => k !== idx)));
      d.appendChild(x);
      overlay.appendChild(d);
    });
  }

  // ---------- viewer ("bladeren"): big pages, zoom, 1 or 2 pages side by side ----------
  const main = $('main');
  const viewer = $('viewer');
  const VIEW_CONCURRENCY = 2;
  const MAX_CANVAS_PIXELS = 16e6;
  const view = { mode: 'grid', fit: 'page', scale: 1, cols: 1, current: 0 };
  const vr = { visible: new Set(), wanted: new Set(), active: 0, gen: 0, scaleOf: new Map(), observer: null };

  function buildViewer() {
    if (vr.observer) vr.observer.disconnect();
    viewer.innerHTML = '';
    vr.visible.clear(); vr.wanted.clear(); vr.scaleOf.clear(); vr.active = 0; vr.gen++;
    vr.observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const i = +en.target.dataset.i;
        if (en.isIntersecting) {
          vr.visible.add(i);
          if (vr.scaleOf.get(i) !== view.scale) vr.wanted.add(i);
        } else {
          // Far out of view: free the canvas so long scan documents don't eat all memory.
          vr.visible.delete(i); vr.wanted.delete(i);
          const c = en.target.querySelector('canvas');
          if (c) { c.width = c.height = 0; c.remove(); }
          vr.scaleOf.delete(i);
        }
      }
      pumpViewer();
    }, { root: main, rootMargin: '100% 50%' });

    for (let i = 0; i < state.pageCount; i++) {
      const el = document.createElement('div');
      el.className = 'vpage';
      el.dataset.i = i;
      el.innerHTML = `
        <div class="vhead">
          <span class="pnum" title="Klik om te selecteren (Shift-klik voor een reeks)"><input type="checkbox" tabindex="-1"> Pagina ${i + 1}</span>
          <span class="badge" hidden></span>
          <button class="vclear" hidden title="Alle vlakken op deze pagina verwijderen">vlakken wissen</button>
        </div>
        <div class="vsheet"><div class="overlay"></div></div>`;
      el.querySelector('.pnum').addEventListener('click', (e) => toggleSelect(i, e.shiftKey));
      el.querySelector('.vclear').addEventListener('click', () => setRects(i, []));
      attachDrawing(el.querySelector('.overlay'), i);
      viewer.appendChild(el);
      vr.observer.observe(el);
      drawViewerRects(i);
    }
    $('vCount').textContent = state.pageCount;
    $('vPage').max = state.pageCount;
  }

  function drawViewerRects(i) {
    const el = viewer.children[i];
    if (!el) return;
    drawEditableRects(el.querySelector('.overlay'), i);
    const n = state.redactions[i].length;
    const badge = el.querySelector('.badge');
    badge.hidden = !n;
    badge.textContent = `${n} vlak${n === 1 ? '' : 'ken'}`;
    el.querySelector('.vclear').hidden = !n;
  }

  function pumpViewer() {
    while (vr.active < VIEW_CONCURRENCY && vr.wanted.size) {
      // Nearest to the current page first.
      let best = null;
      for (const i of vr.wanted) if (best === null || Math.abs(i - view.current) < Math.abs(best - view.current)) best = i;
      vr.wanted.delete(best);
      vr.active++;
      const gen = vr.gen;
      renderViewerPage(best).catch((e) => console.warn('Pagina renderen mislukt', best + 1, e)).finally(() => {
        if (gen !== vr.gen) return;
        vr.active--;
        pumpViewer();
      });
    }
  }

  async function renderViewerPage(i) {
    const el = viewer.children[i];
    const pdf = state.pdf;
    const scale = view.scale;
    const page = await pdf.getPage(i + 1);
    const { w, h } = state.sizes[i];
    const dpr = window.devicePixelRatio || 1;
    const s = Math.min(scale * dpr, Math.sqrt(MAX_CANVAS_PIXELS / (w * h)));
    const vp = page.getViewport({ scale: s });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    try {
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    } finally {
      page.cleanup();
    }
    if (pdf !== state.pdf || !vr.visible.has(i)) { canvas.width = canvas.height = 0; return; }
    const sheet = el.querySelector('.vsheet');
    const old = sheet.querySelector('canvas');
    if (old) { old.width = old.height = 0; old.remove(); }
    sheet.prepend(canvas);
    vr.scaleOf.set(i, scale);
    if (scale !== view.scale) vr.wanted.add(i); // zoom changed while rendering
  }

  function availableArea() {
    const tb = $('toolbar').offsetHeight;
    return {
      w: main.clientWidth - 32 - 4,
      h: main.clientHeight - tb - 26 /* page header */ - 24,
    };
  }

  function computeFit() {
    const { w: W, h: H } = availableArea();
    const { w, h } = state.sizes[view.current] || state.sizes[0];
    if (view.fit === 'page') { view.cols = 1; view.scale = Math.min(H / h, W / w); }
    else if (view.fit === 'two') { view.cols = 2; view.scale = Math.min(H / h, (W - 18) / (2 * w)); }
    else if (view.fit === 'width') { view.cols = 1; view.scale = W / w; }
    view.scale = Math.max(0.1, view.scale);
  }

  function applyLayout(keepPage = true) {
    const anchor = keepPage ? captureAnchor() : null;
    if (view.fit !== 'custom') computeFit();
    viewer.style.gridTemplateColumns = `repeat(${view.cols}, max-content)`;
    for (let i = 0; i < state.pageCount; i++) {
      const sheet = viewer.children[i].querySelector('.vsheet');
      sheet.style.width = Math.round(state.sizes[i].w * view.scale) + 'px';
      sheet.style.height = Math.round(state.sizes[i].h * view.scale) + 'px';
    }
    $('zLabel').textContent = Math.round(view.scale / (96 / 72) * 100) + '%';
    for (const [id, fit] of [['fitPage', 'page'], ['fitTwo', 'two'], ['fitWidth', 'width']]) $(id).classList.toggle('active', view.fit === fit);
    if (anchor) restoreAnchor(anchor);
    for (const i of vr.visible) if (vr.scaleOf.get(i) !== view.scale) vr.wanted.add(i);
    pumpViewer();
  }

  // Keep the same spot of the same page in view when zooming.
  function captureAnchor() {
    const el = viewer.children[view.current];
    if (!el) return null;
    const top = main.getBoundingClientRect().top + $('toolbar').offsetHeight;
    const r = el.getBoundingClientRect();
    return { i: view.current, frac: r.height ? (top - r.top) / r.height : 0 };
  }
  function restoreAnchor(a) {
    const el = viewer.children[a.i];
    const top = main.getBoundingClientRect().top + $('toolbar').offsetHeight;
    const r = el.getBoundingClientRect();
    main.scrollTop += (r.top + Math.max(0, a.frac) * r.height) - top;
  }

  function scrollToPage(i, onlyIfHidden = false) {
    i = Math.max(0, Math.min(state.pageCount - 1, i));
    const el = viewer.children[i];
    const top = main.getBoundingClientRect().top + $('toolbar').offsetHeight;
    const r = el.getBoundingClientRect();
    if (onlyIfHidden && r.top >= top && r.bottom <= main.getBoundingClientRect().bottom) return;
    main.scrollTop += r.top - top - 8;
    setCurrent(i);
  }

  function setCurrent(i) {
    view.current = i;
    if (document.activeElement !== $('vPage')) $('vPage').value = i + 1;
  }

  function updateCurrentFromScroll() {
    if (view.mode !== 'viewer' || !state.pageCount) return;
    const mid = main.getBoundingClientRect().top + $('toolbar').offsetHeight + main.clientHeight * 0.25;
    let cur = null;
    for (const i of [...vr.visible].sort((a, b) => a - b)) {
      const r = viewer.children[i].getBoundingClientRect();
      if (r.bottom > mid) { cur = i; break; }
    }
    if (cur !== null) setCurrent(cur);
  }
  let scrollTimer = 0;
  main.addEventListener('scroll', () => {
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => { scrollTimer = 0; updateCurrentFromScroll(); }, 80);
  });

  function setMode(mode, page) {
    if (!state.pdf) return;
    view.mode = mode;
    $('workspace').className = 'mode-' + mode;
    main.classList.toggle('dark', mode === 'viewer');
    $('modeGrid').classList.toggle('active', mode === 'grid');
    $('modeView').classList.toggle('active', mode === 'viewer');
    if (mode === 'viewer') {
      if (page !== undefined) setCurrent(page);
      applyLayout(false);
      scrollToPage(view.current);
      main.focus({ preventScroll: true });
    } else {
      // Free the large page images.
      for (const el of viewer.querySelectorAll('canvas')) { el.width = el.height = 0; el.remove(); }
      vr.scaleOf.clear(); vr.wanted.clear();
      const card = grid.children[view.current];
      if (card) card.scrollIntoView({ block: 'center' });
    }
  }

  const step = () => view.cols;
  $('modeGrid').onclick = () => setMode('grid');
  $('modeView').onclick = () => setMode('viewer');
  $('vPrev').onclick = () => scrollToPage(view.current - step());
  $('vNext').onclick = () => scrollToPage(view.current + step());
  $('vPage').addEventListener('change', () => scrollToPage((+$('vPage').value || 1) - 1));
  $('vPage').addEventListener('keydown', (e) => { if (e.key === 'Enter') { scrollToPage((+$('vPage').value || 1) - 1); main.focus({ preventScroll: true }); } });
  const zoomBy = (f) => { view.fit = 'custom'; view.scale = Math.max(0.1, Math.min(8, view.scale * f)); applyLayout(); };
  $('zIn').onclick = () => zoomBy(1.2);
  $('zOut').onclick = () => zoomBy(1 / 1.2);
  $('fitPage').onclick = () => { view.fit = 'page'; applyLayout(); scrollToPage(view.current); };
  $('fitTwo').onclick = () => { view.fit = 'two'; applyLayout(); scrollToPage(view.current - (view.current % 2)); };
  $('fitWidth').onclick = () => { view.fit = 'width'; applyLayout(); };
  $('fullscreen').onclick = toggleFullscreen;
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  main.addEventListener('wheel', (e) => {
    if (view.mode !== 'viewer' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY * 0.002));
  }, { passive: false });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (view.mode === 'viewer' && view.fit !== 'custom') applyLayout(); }, 120);
  });

  document.addEventListener('keydown', (e) => {
    if (!state.pdf) return;
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); undo(); return; }
    if (view.mode !== 'viewer' || typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); $('vPrev').click(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); $('vNext').click(); }
    else if (e.key === 'Home') { e.preventDefault(); scrollToPage(0); }
    else if (e.key === 'End') { e.preventDefault(); scrollToPage(state.pageCount - 1); }
    else if (e.key === '+' || e.key === '=') zoomBy(1.2);
    else if (e.key === '-') zoomBy(1 / 1.2);
    else if (e.key.toLowerCase() === 'f') toggleFullscreen();
    else if (e.key === 'Escape' && !document.fullscreenElement) setMode('grid');
  });

  // ---------- export ----------
  $('dlSel').onclick = () => exportPdf([...state.selected].sort((a, b) => a - b));
  $('dlAll').onclick = () => exportPdf([...Array(state.pageCount).keys()]);

  async function exportPdf(indices) {
    if (!indices.length) return;
    showBusy('PDF maken…');
    try {
      const out = await PDFDocument.create();
      let src = null;
      if (!state.encrypted) {
        setBusyText('Bestand voorbereiden…');
        try { src = await PDFDocument.load(state.bytes, { updateMetadata: false }); }
        catch (e) { console.warn("pdf-lib kan dit bestand niet lezen; alle pagina's worden als afbeelding opgeslagen", e); }
      }
      const dpi = +$('dpi').value;
      const color = $('fillColor').value;
      let rasterized = 0;

      for (let n = 0; n < indices.length; n++) {
        const i = indices[n];
        setBusyText(`Pagina ${n + 1} van ${indices.length} verwerken…`);
        if (src && !state.redactions[i].length) {
          // Untouched page: copy as-is (text stays selectable, quality unchanged).
          const [p] = await out.copyPages(src, [i]);
          out.addPage(p);
        } else {
          // Redacted page: render to an image, paint the boxes onto the pixels and keep only the image.
          // The original text, images and fonts of this page are NOT carried over, so nothing is recoverable.
          const jpg = await rasterizePage(i, dpi, state.redactions[i], color);
          const img = await out.embedJpg(jpg);
          const { w, h } = state.sizes[i];
          const page = out.addPage([w, h]);
          page.drawImage(img, { x: 0, y: 0, width: w, height: h });
          rasterized++;
        }
      }
      // Clear document metadata so nothing from the original leaks through it.
      out.setTitle(''); out.setAuthor(''); out.setSubject(''); out.setKeywords([]);
      out.setProducer(''); out.setCreator('');
      const now = new Date(); out.setCreationDate(now); out.setModificationDate(now);

      setBusyText('Opslaan…');
      const pdfBytes = await out.save({ objectsPerTick: 20 });
      const anyRedacted = indices.some((i) => state.redactions[i].length);
      let name = state.fileName;
      if (indices.length !== state.pageCount) name += '_p' + describeRange(indices);
      if (anyRedacted) name += '_geanonimiseerd';
      src = null;
      download(pdfBytes, name + '.pdf');
      if (anyRedacted) state.dirty = false;
    } catch (err) {
      console.error(err);
      alert('Er ging iets mis bij het maken van de PDF:\n' + (err.message || err));
    } finally {
      hideBusy();
    }
  }

  async function rasterizePage(i, dpi, rects, color) {
    const page = await state.pdf.getPage(i + 1);
    const base = page.getViewport({ scale: 1 });
    const MAX_PIXELS = 24e6;
    const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / (base.width * base.height)));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
    ctx.fillStyle = color;
    for (const r of rects) {
      // Round outward so the edges are fully covered.
      const x0 = Math.floor(r.x * canvas.width) - 1, y0 = Math.floor(r.y * canvas.height) - 1;
      const x1 = Math.ceil((r.x + r.w) * canvas.width) + 1, y1 = Math.ceil((r.y + r.h) * canvas.height) + 1;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
    canvas.width = canvas.height = 0; // free memory
    page.cleanup();
    return new Uint8Array(await blob.arrayBuffer());
  }

  function describeRange(indices) {
    const parts = [];
    for (let k = 0; k < indices.length; k++) {
      let a = indices[k], b = a;
      while (indices[k + 1] === b + 1) b = indices[++k];
      parts.push(a === b ? `${a + 1}` : `${a + 1}-${b + 1}`);
    }
    const s = parts.join(',');
    return s.length > 40 ? s.slice(0, 40) + '…' : s;
  }

  function download(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------- busy overlay ----------
  function showBusy(t) { setBusyText(t); $('busy').hidden = false; }
  function setBusyText(t) { $('busyText').textContent = t; }
  function hideBusy() { $('busy').hidden = true; }

  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
  });
})();
