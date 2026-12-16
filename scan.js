// Scan screen: collect photos one by one, read them with Gemini, apply sure results, review the rest.
import { state, bus, setValues, groupsOf, getSettings } from './store.js';
import { compressImage, scanImage, classify } from './gemini.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let photos = []; // { blob, url }
let busy = false;
let session = null; // { branch, group, urls, pending: [...] }

export function initScan({ toast, gotoData }) {
  const branchEl = $('scanBranch');
  const groupEl = $('scanGroup');

  function fillGroups() {
    const previous = groupEl.value;
    const groups = groupsOf(branchEl.value);
    groupEl.innerHTML = groups.length ? groups.map((g) => `<option>${esc(g)}</option>`).join('') : '<option value="">No data loaded</option>';
    if (groups.includes(previous)) groupEl.value = previous;
    $('scanHint').textContent = groups.length ? '' : `Import ${branchEl.value} files on the Data tab first.`;
    refreshButtons();
  }
  bus.addEventListener('view', (e) => {
    if (e.detail.name !== 'scan') return;
    if (!photos.length && !busy) branchEl.value = e.detail.branch;
    fillGroups();
  });
  const rowsOfGroup = () => state.rows[branchEl.value].filter((r) => r.group === groupEl.value);

  function refreshButtons() {
    const ready = photos.length > 0 && groupEl.value && !busy;
    $('scanDone').disabled = !ready;
    $('scanDone').textContent = photos.length ? `Done · Scan ${photos.length} photo${photos.length > 1 ? 's' : ''}` : 'Done · Scan photos';
  }

  function drawTray() {
    $('tray').innerHTML = photos.map((p, i) => `<div class="thumb" data-i="${i}"><img src="${p.url}" alt="Photo ${i + 1}"><span>${i + 1}</span><button type="button" aria-label="Remove photo ${i + 1}" data-remove="${i}">×</button></div>`).join('');
    refreshButtons();
  }

  async function addFiles(files) {
    for (const file of files) {
      try {
        const blob = await compressImage(file);
        photos.push({ blob, url: URL.createObjectURL(blob) });
        drawTray();
      } catch (error) {
        toast(`Photo skipped: ${error.message}`, true);
      }
    }
  }

  $('camInput').addEventListener('change', async (e) => { await addFiles([...e.target.files]); e.target.value = ''; });
  $('picInput').addEventListener('change', async (e) => { await addFiles([...e.target.files]); e.target.value = ''; });
  $('tray').addEventListener('click', (e) => {
    const remove = e.target.closest('[data-remove]');
    if (remove) {
      const [gone] = photos.splice(Number(remove.dataset.remove), 1);
      URL.revokeObjectURL(gone.url);
      drawTray();
      return;
    }
    const thumb = e.target.closest('.thumb');
    if (thumb) openPhoto(photos[Number(thumb.dataset.i)].url);
  });
  branchEl.addEventListener('change', fillGroups);
  groupEl.addEventListener('change', refreshButtons);
  document.querySelector('[data-view="scan"]').addEventListener('click', fillGroups);

  function openPhoto(url) {
    $('lightImg').src = url;
    $('lightbox').showModal();
  }

  function setProgress(done, total, text) {
    $('scanProgress').hidden = false;
    $('scanProgress').querySelector('i').style.width = `${Math.round((done / total) * 100)}%`;
    $('scanProgress').querySelector('p').textContent = text;
  }
  function fail(text) {
    $('scanError').hidden = !text;
    $('scanError').textContent = text || '';
  }

  $('scanDone').addEventListener('click', async () => {
    const settings = getSettings();
    fail('');
    if (!settings.geminiKey) { fail('Add your Gemini API key in Settings (gear icon) first.'); return; }
    const b = branchEl.value;
    const group = groupEl.value;
    const rows = rowsOfGroup();
    if (!rows.length) { fail('This group has no data.'); return; }
    busy = true;
    refreshButtons();
    $('scanResult').hidden = true;
    const perImage = [];
    const used = photos.slice();
    try {
      for (let i = 0; i < used.length; i++) {
        setProgress(i, used.length, `Reading photo ${i + 1} of ${used.length}…`);
        const items = await scanImage({ apiKey: settings.geminiKey, model: settings.model, blob: used[i].blob, branch: b, rows });
        perImage.push(items);
        document.querySelectorAll('#tray .thumb')[i]?.classList.add('done');
      }
      setProgress(used.length, used.length, 'Checking results…');
    } catch (error) {
      busy = false;
      refreshButtons();
      fail(`Scan stopped on photo ${perImage.length + 1}: ${error.message}`);
      return;
    }
    busy = false;
    const result = classify(perImage, rows, settings.threshold);
    // Rows are looked up again by code, because classify() indexes within this group only.
    const sameGroup = state.rows[b].filter((r) => r.group === group);
    for (const p of result.auto) setValues(b, sameGroup[p.index], p.newMin, p.newMax, 'scan');
    session = {
      branch: b, group, urls: used.map((p) => p.url), sameGroup, autoCount: result.auto.length,
      pending: [
        ...result.review.map((p, k) => ({ id: `r${k}`, kind: 'review', ...p })),
        ...result.unmatched.map((u, k) => ({ id: `u${k}`, kind: 'unmatched', ...u })),
      ],
    };
    photos = [];
    $('tray').innerHTML = '';
    $('scanProgress').hidden = true;
    refreshButtons();
    drawResult();
  });

  function updateSummary() {
    const left = session.pending.length;
    $('scanSummary').textContent = `${session.autoCount} parts updated (highlighted in red on the Data tab). ${left ? `${left} still need your check below.` : 'Nothing left to check.'}`;
  }

  function drawResult() {
    $('scanResult').hidden = false;
    updateSummary();
    $('reviewList').innerHTML = session.pending.map((p) => {
      const photo = `<button class="btn small" data-photo="${p.id}">View photo ${p.image + 1}</button>`;
      if (p.kind === 'unmatched') {
        return `<div class="rcard" data-id="${p.id}"><h4>Unknown code: ${esc(p.rawCode)}</h4><p class="why">Could not match this to a part in ${esc(session.group)}.</p>`
          + `<div class="vals"><label>Part <input list="scanCodes" data-field="code" placeholder="Pick part"></label>`
          + `<label>Min <input data-field="min" inputmode="decimal" value="${esc(p.min ?? '')}"></label><label>Max <input data-field="max" inputmode="decimal" value="${esc(p.max ?? '')}"></label></div>`
          + `<div class="acts"><button class="btn primary small" data-act="accept">Apply</button>${photo}<button class="btn danger small" data-act="reject">Ignore</button></div></div>`;
      }
      const row = session.sameGroup[p.index];
      return `<div class="rcard" data-id="${p.id}"><h4>${esc(row.code)}</h4><p>${esc(row.desc)}</p>`
        + `<p class="why">${esc(p.flags.join(' · '))}</p>`
        + `<p>Now: Min <b>${esc(row.min)}</b> · Max <b>${esc(row.max)}</b></p>`
        + `<div class="vals"><label>Min <input data-field="min" inputmode="decimal" value="${esc(p.newMin)}"></label><label>Max <input data-field="max" inputmode="decimal" value="${esc(p.newMax)}"></label></div>`
        + `<div class="acts"><button class="btn primary small" data-act="accept">Accept</button>${photo}<button class="btn danger small" data-act="reject">Reject</button></div></div>`;
    }).join('');
    $('scanCodes')?.remove();
    const list = document.createElement('datalist');
    list.id = 'scanCodes';
    list.innerHTML = session.sameGroup.map((r) => `<option value="${esc(r.code)}">${esc(r.desc)}`).join('');
    $('scanResult').appendChild(list);
    $('scanResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('reviewList').addEventListener('click', (e) => {
    const card = e.target.closest('.rcard');
    if (!card) return;
    const item = session.pending.find((p) => p.id === card.dataset.id);
    if (e.target.dataset.photo) { openPhoto(session.urls[item.image]); return; }
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'accept') {
      const val = (f) => card.querySelector(`[data-field="${f}"]`).value.trim();
      const min = val('min') === '' ? '' : Number(val('min'));
      const max = val('max') === '' ? '' : Number(val('max'));
      if ([min, max].some((v) => v !== '' && !(v >= 0))) { toast('Enter valid numbers', true); return; }
      let row = session.sameGroup[item.index];
      if (item.kind === 'unmatched') {
        row = session.sameGroup.find((r) => r.code === val('code'));
        if (!row) { toast('Pick a part from the list', true); return; }
      }
      setValues(session.branch, row, min, max, 'scan');
      session.autoCount += 1;
    }
    session.pending = session.pending.filter((p) => p.id !== item.id);
    card.classList.add('gone');
    setTimeout(() => { card.remove(); updateSummary(); }, 220);
  });

  $('scanFinish').addEventListener('click', () => {
    const { branch: b, group } = session;
    $('scanResult').hidden = true;
    gotoData(b, group);
    toast('Scan finished');
  });

  window.__scan = { addFiles, get session() { return session; } };
  fillGroups();
}
