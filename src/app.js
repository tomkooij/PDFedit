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
      buildGrid();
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
          <button class="edit-btn" title="Vlakken weglakken op deze pagina">✎</button>
        </div>`;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.edit-btn')) { openEditor(i); return; }
        toggleSelect(i, e.shiftKey);
      });
      card.addEventListener('dblclick', (e) => { if (!e.target.closest('.card-foot')) openEditor(i); });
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

  // ---------- redaction editor ----------
  const ed = { page: 0, renderTask: null, draft: null, start: null, history: [] };
  const overlay = $('edOverlay');

  function openEditor(i) {
    $('editor').hidden = false;
    ed.history = [];
    showEditorPage(i);
  }
  function closeEditor() {
    $('editor').hidden = true;
    if (ed.renderTask) ed.renderTask.cancel();
  }

  async function showEditorPage(i) {
    ed.page = i;
    $('edLabel').textContent = `Pagina ${i + 1} / ${state.pageCount}`;
    $('edPrev').disabled = i === 0;
    $('edNext').disabled = i === state.pageCount - 1;

    const stage = $('edStage');
    const { w, h } = state.sizes[i];
    const fit = Math.min((stage.clientWidth - 40) / w, (stage.clientHeight - 40) / h);
    const scale = Math.max(0.5, Math.min(fit, 3));
    const cssW = Math.floor(w * scale), cssH = Math.floor(h * scale);
    const wrap = $('edWrap');
    wrap.style.width = cssW + 'px'; wrap.style.height = cssH + 'px';
    drawEditorRects();

    if (ed.renderTask) ed.renderTask.cancel();
    const page = await state.pdf.getPage(i + 1);
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: scale * dpr });
    const canvas = $('edCanvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    canvas.style.width = cssW + 'px'; canvas.style.height = cssH + 'px';
    ed.renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
    try { await ed.renderTask.promise; } catch (e) { /* cancelled */ }
    page.cleanup();
  }

  function drawEditorRects() {
    overlay.innerHTML = '';
    state.redactions[ed.page].forEach((r, idx) => {
      const d = rectEl(r);
      const x = document.createElement('button');
      x.className = 'x'; x.textContent = '×'; x.title = 'Vlak verwijderen';
      x.addEventListener('pointerdown', (e) => e.stopPropagation());
      x.addEventListener('click', () => {
        ed.history.push({ page: ed.page, rects: state.redactions[ed.page].slice() });
        state.redactions[ed.page].splice(idx, 1);
        changed();
      });
      d.appendChild(x);
      overlay.appendChild(d);
    });
  }

  function changed() { state.dirty = true; drawEditorRects(); drawThumbRedactions(ed.page); }

  function relPos(e) {
    const b = overlay.getBoundingClientRect();
    return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) };
  }
  const clamp = (v) => Math.min(1, Math.max(0, v));

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    overlay.setPointerCapture(e.pointerId);
    ed.start = relPos(e);
    ed.draft = document.createElement('div');
    ed.draft.className = 'r draft';
    overlay.appendChild(ed.draft);
    updateDraft(ed.start);
  });
  overlay.addEventListener('pointermove', (e) => { if (ed.start) updateDraft(relPos(e)); });
  overlay.addEventListener('pointerup', (e) => {
    if (!ed.start) return;
    const r = draftRect(relPos(e));
    ed.start = null; ed.draft.remove(); ed.draft = null;
    const b = overlay.getBoundingClientRect();
    if (r.w * b.width < 4 || r.h * b.height < 4) return; // just a click
    ed.history.push({ page: ed.page, rects: state.redactions[ed.page].slice() });
    state.redactions[ed.page].push(r);
    changed();
  });
  overlay.addEventListener('pointercancel', () => { if (ed.draft) ed.draft.remove(); ed.start = ed.draft = null; });

  function draftRect(p) {
    const s = ed.start;
    return { x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) };
  }
  function updateDraft(p) {
    const r = draftRect(p);
    Object.assign(ed.draft.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' });
  }

  $('edPrev').onclick = () => ed.page > 0 && showEditorPage(ed.page - 1);
  $('edNext').onclick = () => ed.page < state.pageCount - 1 && showEditorPage(ed.page + 1);
  $('edClose').onclick = closeEditor;
  $('edClear').onclick = () => {
    if (!state.redactions[ed.page].length) return;
    ed.history.push({ page: ed.page, rects: state.redactions[ed.page].slice() });
    state.redactions[ed.page] = [];
    changed();
  };
  function undo() {
    const h = ed.history.pop();
    if (!h) return;
    state.redactions[h.page] = h.rects;
    if (h.page !== ed.page) showEditorPage(h.page);
    state.dirty = true;
    drawEditorRects(); drawThumbRedactions(h.page);
  }
  document.addEventListener('keydown', (e) => {
    if ($('editor').hidden) return;
    if (e.key === 'Escape') closeEditor();
    else if (e.key === 'ArrowLeft') $('edPrev').click();
    else if (e.key === 'ArrowRight') $('edNext').click();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
  });
  window.addEventListener('resize', () => { if (!$('editor').hidden) showEditorPage(ed.page); });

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
