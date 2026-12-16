// Scan screen: collect photos one by one, find each page's group, read the pen changes,
// apply the sure ones and ask for a human look at the rest.
import {
  state, bus, setValues, groupsOf, getSettings, setSettings, modelChain, opinionModel,
} from './store.js';
import {
  compressImage, detectGroup, readPage, classify, needsSecondOpinion, agrees, listModels, pickModels, probeModels,
} from './gemini.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// status: new | ok | nogroup | unreadable | error
let photos = [];
let busy = false;
let session = null; // { branch, autoCount, pending: [] }

export function initScan({ toast, gotoData }) {
  const branchEl = $('scanBranch');
  const groupEl = $('scanGroup');

  const groupInfo = (branch) => groupsOf(branch).map((name) => ({
    name,
    aliases: [...new Set(state.rows[branch].filter((r) => r.group === name && r.ig && r.ig !== name).map((r) => r.ig))].slice(0, 3),
  }));

  function fillGroups() {
    const previous = groupEl.value;
    const groups = groupsOf(branchEl.value);
    groupEl.innerHTML = groups.length
      ? `<option value="">Auto-detect group from each photo</option>${groups.map((g) => `<option>${esc(g)}</option>`).join('')}`
      : '<option value="">No data loaded</option>';
    if (groups.includes(previous)) groupEl.value = previous;
    $('scanHint').textContent = groups.length ? '' : `Import ${branchEl.value} files on the Data tab first.`;
    refreshButtons();
  }
  bus.addEventListener('view', (e) => {
    if (e.detail.name !== 'scan') return;
    if (!photos.length && !busy) branchEl.value = e.detail.branch;
    fillGroups();
  });

  const waiting = () => photos.filter((p) => p.status === 'new' || p.status === 'error').length;
  function refreshButtons() {
    const ready = waiting() > 0 && groupsOf(branchEl.value).length > 0 && !busy;
    $('scanDone').disabled = !ready;
    const n = waiting();
    $('scanDone').textContent = n ? `Done · Scan ${n} photo${n > 1 ? 's' : ''}` : 'Done · Scan photos';
  }

  function drawTray() {
    $('tray').innerHTML = photos.map((p, i) => {
      const cls = p.status === 'ok' ? ' done' : ['nogroup', 'unreadable', 'error'].includes(p.status) ? ' bad' : '';
      return `<div class="thumb${cls}" data-i="${i}"><img src="${p.url}" alt="Photo ${i + 1}"><span>${i + 1}</span>`
        + `<button type="button" aria-label="Remove photo ${i + 1}" data-remove="${i}">×</button></div>`;
    }).join('');
    refreshButtons();
  }

  async function addFiles(files) {
    for (const file of files) {
      try {
        const blob = await compressImage(file);
        photos.push({ blob, url: URL.createObjectURL(blob), status: 'new', group: '', note: '', model: '', items: [], settled: false });
        drawTray();
      } catch (error) {
        toast(`Photo skipped: ${error.message}`, true);
      }
    }
  }
  function removePhoto(i) {
    const [gone] = photos.splice(i, 1);
    URL.revokeObjectURL(gone.url);
    drawTray();
    if (session) drawPhotos();
  }

  $('camInput').addEventListener('change', async (e) => { await addFiles([...e.target.files]); e.target.value = ''; });
  $('picInput').addEventListener('change', async (e) => { await addFiles([...e.target.files]); e.target.value = ''; });
  $('tray').addEventListener('click', (e) => {
    const remove = e.target.closest('[data-remove]');
    if (remove) { removePhoto(Number(remove.dataset.remove)); return; }
    const thumb = e.target.closest('.thumb');
    if (thumb) openPhoto(photos[Number(thumb.dataset.i)].url);
  });
  branchEl.addEventListener('change', fillGroups);
  groupEl.addEventListener('change', refreshButtons);

  function openPhoto(url) {
    $('lightImg').src = url;
    $('lightbox').showModal();
  }
  // The progress line counts seconds so a slow model never looks frozen.
  let tickText = '';
  let tickStart = 0;
  let tickTimer = null;
  const paintTick = () => {
    $('scanProgress').querySelector('p').textContent = tickStart
      ? `${tickText} · ${Math.round((Date.now() - tickStart) / 1000)}s` : tickText;
  };
  function setProgress(done, total, text) {
    $('scanProgress').hidden = false;
    $('scanProgress').querySelector('i').style.width = `${Math.round((done / Math.max(total, 1)) * 100)}%`;
    tickText = text;
    paintTick();
  }
  function fail(text) {
    $('scanError').hidden = !text;
    $('scanError').textContent = text || '';
  }

  /* ----- reading ----- */

  async function readOne(photo, ctx, onNote) {
    const { settings, models, branch, groups, fixed } = ctx;
    let group = photo.group || fixed;
    if (!group) {
      // Reading the group name needs far less detail, so a small copy is sent: much faster.
      photo.small ||= await compressImage(photo.blob, 900, 0.7);
      const d = await detectGroup({ apiKey: settings.geminiKey, models, blob: photo.small, groups, onNote });
      photo.model = d.model;
      if (!d.readable) { photo.status = 'unreadable'; photo.note = d.issue || 'The photo is not clear enough to read'; return; }
      if (!d.group) {
        photo.status = 'nogroup';
        photo.note = d.raw ? `"${d.raw}" is not a group in the imported data` : (d.issue || 'Group name not found on this page');
        return;
      }
      group = d.group;
    }
    photo.group = group;
    const rows = state.rows[branch].filter((r) => r.group === group);
    const page = await readPage({ apiKey: settings.geminiKey, models, blob: photo.blob, branch, group, rows, onNote });
    photo.model = page.model;
    if (!page.readable) { photo.status = 'unreadable'; photo.note = page.issue || 'The photo is not clear enough to read'; return; }
    photo.items = page.items;
    photo.status = 'ok';
    photo.note = '';
  }

  async function settle(indices, ctx, onNote) {
    const { settings, branch } = ctx;
    const byGroup = new Map();
    for (const i of indices) {
      const p = photos[i];
      if (p.status !== 'ok' || p.settled) continue;
      if (!byGroup.has(p.group)) byGroup.set(p.group, []);
      byGroup.get(p.group).push({ image: i, items: p.items });
      p.settled = true;
    }
    for (const [group, entries] of byGroup) {
      const rows = state.rows[branch].filter((r) => r.group === group);
      const result = classify(entries, rows, settings.threshold);
      let { auto, review } = result;
      const second = opinionModel(settings);
      if (settings.crossCheck && second) {
        const candidates = review.filter(needsSecondOpinion);
        const images = [...new Set(candidates.map((c) => c.image))];
        const opinions = new Map();
        for (const image of images) {
          if (photos[image].model === second) continue;
          try {
            onNote?.(`Double-checking photo ${image + 1} with ${second}…`);
            const page = await readPage({
              apiKey: settings.geminiKey, models: [second], blob: photos[image].blob, branch, group, rows, onNote,
            });
            opinions.set(image, page.items);
          } catch { /* keep the doubtful ones for the human check */ }
        }
        for (const c of candidates) {
          if (opinions.has(c.image) && agrees(c, opinions.get(c.image))) {
            review = review.filter((r) => r !== c);
            auto.push({ ...c, flags: [] });
          }
        }
      }
      for (const p of auto) setValues(branch, p.row, p.newMin, p.newMax, 'scan');
      session.autoCount += auto.length;
      session.groups.add(group);
      session.pending.push(
        ...review.map((p) => ({ id: `r${session.seq++}`, kind: 'review', group, ...p })),
        ...result.unmatched.map((u) => ({ id: `u${session.seq++}`, kind: 'unmatched', group, ...u })),
      );
    }
  }

  async function run(indices) {
    tickStart = Date.now();
    tickTimer = setInterval(paintTick, 1000);
    try {
      await runInner(indices);
    } finally {
      clearInterval(tickTimer);
      tickStart = 0;
    }
  }

  async function runInner(indices) {
    let settings = getSettings();
    fail('');
    if (!settings.geminiKey) { fail('Add your Gemini API key in Settings (gear icon) first.'); return; }
    const branch = branchEl.value;
    if (!session || session.branch !== branch) session = { branch, autoCount: 0, pending: [], seq: 0, groups: new Set() };
    busy = true;
    refreshButtons();
    let fatal = '';
    let step = 0;
    const onNote = (t) => setProgress(step, indices.length, t);

    // Ask Google which models this key can use now, and save the newest three.
    const refreshModels = async () => {
      onNote('Finding the models your key can use…');
      const tested = await probeModels(settings.geminiKey, pickModels(await listModels(settings.geminiKey), 10), { want: 4, onNote });
      const picked = tested.filter((t) => t.ok).map((t) => t.name);
      if (!picked.length) throw Object.assign(new Error(`No model could read a test photo (${tested.map((t) => `${t.name}: ${t.error}`).join('; ')})`), { fatal: true });
      setSettings({ model: picked[0], modelSecondary: picked[1] || '', modelBackup: picked.slice(2).join(', ') });
      settings = getSettings();
      toast(`Using models: ${picked.join(', ')}`);
    };
    try {
      if (!modelChain(settings).length) await refreshModels();
    } catch (error) {
      busy = false;
      refreshButtons();
      fail(`Could not list models: ${error.message}`);
      return;
    }
    const ctx = { settings, models: modelChain(settings), branch, groups: groupInfo(branch), fixed: groupEl.value };
    let refreshing = null;
    let next = 0;
    // Three photos are read at the same time. The free limits (RPM) allow it, and it is about 3x faster.
    const worker = async () => {
      while (!fatal && next < indices.length) {
        const i = indices[next++];
        setProgress(step, indices.length, `Reading photo ${i + 1}… (${step} of ${indices.length} done)`);
        try {
          try {
            await readOne(photos[i], ctx, onNote);
          } catch (error) {
            if (!error.unavailable || ctx.refreshed) throw error;
            refreshing ||= refreshModels().then(() => { ctx.refreshed = true; ctx.settings = settings; ctx.models = modelChain(settings); });
            await refreshing;
            await readOne(photos[i], ctx, onNote);
          }
        } catch (error) {
          photos[i].status = 'error';
          photos[i].note = error.message;
          if (error.fatal) fatal = error.message;
        }
        step += 1;
        setProgress(step, indices.length, `${step} of ${indices.length} photos done`);
        drawTray();
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, indices.length) }, worker));
    if (fatal) {
      busy = false;
      refreshButtons();
      fail(`Stopped: ${fatal}. Check the Gemini key in Settings.`);
      drawResult();
      return;
    }
    setProgress(indices.length, indices.length, 'Checking results…');
    await settle(indices, ctx, onNote);
    busy = false;
    $('scanProgress').hidden = true;
    drawTray();
    drawResult();
  }

  $('scanDone').addEventListener('click', () => {
    const indices = photos.map((p, i) => (p.status === 'new' || p.status === 'error' ? i : -1)).filter((i) => i >= 0);
    if (indices.length) run(indices);
  });

  /* ----- results ----- */

  function drawPhotos() {
    const groups = groupsOf(session.branch);
    $('photoList').innerHTML = photos.map((p, i) => {
      const bad = ['nogroup', 'unreadable', 'error'].includes(p.status);
      const found = p.items.length;
      const text = p.status === 'ok'
        ? `<b>${esc(p.group)}</b><small>${found} change${found === 1 ? '' : 's'} found${p.model ? ` · ${esc(p.model)}` : ''}</small>`
        : p.status === 'new' ? '<b>Waiting to be scanned</b>'
          : `<b>${p.status === 'unreadable' ? 'Photo not readable' : p.status === 'nogroup' ? 'Group not recognised' : 'Could not read'}</b><small>${esc(p.note)}</small>`;
      const acts = bad
        ? `<div class="acts"><select data-pick="${i}"><option value="">Choose group…</option>${groups.map((g) => `<option>${esc(g)}</option>`).join('')}</select>`
          + `<button class="btn small" data-reread="${i}">Read again</button><button class="btn small" data-retake="${i}">Retake</button>`
          + `<button class="btn small danger" data-drop="${i}">Remove</button></div>` : '';
      return `<div class="prow${bad ? ' bad' : ''}"><img src="${p.url}" alt="Photo ${i + 1}" data-view="${i}"><div class="info"><small>Photo ${i + 1}</small>${text}${acts}</div></div>`;
    }).join('');
  }

  function updateSummary() {
    const left = session.pending.length;
    const bad = photos.filter((p) => ['nogroup', 'unreadable', 'error'].includes(p.status)).length;
    $('scanSummary').textContent = `${session.autoCount} parts updated (red on the Data tab). `
      + `${left ? `${left} need your check.` : 'Nothing to check.'}${bad ? ` ${bad} photo${bad > 1 ? 's need' : ' needs'} attention.` : ''}`;
    $('reviewTitle').hidden = !left;
  }

  function drawResult() {
    if (!session) return;
    $('scanResult').hidden = false;
    updateSummary();
    drawPhotos();
    drawReview();
    $('scanResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function drawReview() {
    $('reviewList').innerHTML = session.pending.map((p) => {
      const photo = `<button class="btn small" data-photo="${p.id}">View photo ${p.image + 1}</button>`;
      if (p.kind === 'unmatched') {
        return `<div class="rcard" data-id="${p.id}"><span class="grp">${esc(p.group)}</span><h4>Unknown code: ${esc(p.rawCode)}</h4><p class="why">Could not match this to a part in this group.</p>`
          + `<div class="vals"><label>Part <input list="scanCodes" data-field="code" placeholder="Pick part"></label>`
          + `<label>Min <input data-field="min" inputmode="decimal" value="${esc(p.min ?? '')}"></label><label>Max <input data-field="max" inputmode="decimal" value="${esc(p.max ?? '')}"></label></div>`
          + `<div class="acts"><button class="btn primary small" data-act="accept">Apply</button>${photo}<button class="btn danger small" data-act="reject">Ignore</button></div></div>`;
      }
      const row = p.row;
      return `<div class="rcard" data-id="${p.id}"><span class="grp">${esc(p.group)}</span><h4>${esc(row.code)}</h4><p>${esc(row.desc)}</p>`
        + `<p class="why">${esc(p.flags.join(' · '))}</p>`
        + `<p>Now: Min <b>${esc(row.min)}</b> · Max <b>${esc(row.max)}</b></p>`
        + `<div class="vals"><label>Min <input data-field="min" inputmode="decimal" value="${esc(p.newMin)}"></label><label>Max <input data-field="max" inputmode="decimal" value="${esc(p.newMax)}"></label></div>`
        + `<div class="acts"><button class="btn primary small" data-act="accept">Accept</button>${photo}<button class="btn danger small" data-act="reject">Reject</button></div></div>`;
    }).join('');
    $('scanCodes')?.remove();
    const list = document.createElement('datalist');
    list.id = 'scanCodes';
    list.innerHTML = state.rows[session.branch].filter((r) => session.groups.has(r.group))
      .map((r) => `<option value="${esc(r.code)}">${esc(r.group)} · ${esc(r.desc)}`).join('');
    $('scanResult').appendChild(list);
  }

  $('photoList').addEventListener('click', (e) => {
    const t = e.target;
    if (t.dataset.view !== undefined) { openPhoto(photos[Number(t.dataset.view)].url); return; }
    if (t.dataset.drop !== undefined) { removePhoto(Number(t.dataset.drop)); updateSummary(); return; }
    if (t.dataset.retake !== undefined) { removePhoto(Number(t.dataset.retake)); updateSummary(); $('camInput').click(); return; }
    if (t.dataset.reread !== undefined) {
      const i = Number(t.dataset.reread);
      const pick = $('photoList').querySelector(`[data-pick="${i}"]`).value;
      if (pick) photos[i].group = pick;
      photos[i].status = 'new';
      run([i]);
    }
  });

  $('reviewList').addEventListener('click', (e) => {
    const card = e.target.closest('.rcard');
    if (!card) return;
    const item = session.pending.find((p) => p.id === card.dataset.id);
    if (e.target.dataset.photo) { openPhoto(photos[item.image].url); return; }
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'accept') {
      const val = (f) => card.querySelector(`[data-field="${f}"]`).value.trim();
      const min = val('min') === '' ? '' : Number(val('min'));
      const max = val('max') === '' ? '' : Number(val('max'));
      if ([min, max].some((v) => v !== '' && !(v >= 0))) { toast('Enter valid numbers', true); return; }
      let row = item.row;
      if (item.kind === 'unmatched') {
        row = state.rows[session.branch].find((r) => r.group === item.group && r.code === val('code'));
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
    const { branch } = session;
    const groups = [...session.groups];
    $('scanResult').hidden = true;
    photos.forEach((p) => URL.revokeObjectURL(p.url));
    photos = [];
    session = null;
    drawTray();
    gotoData(branch, groups.length === 1 ? groups[0] : '');
    toast('Scan finished');
  });

  window.__scan = { addFiles, get photos() { return photos; }, get session() { return session; } };
  fillGroups();
}
