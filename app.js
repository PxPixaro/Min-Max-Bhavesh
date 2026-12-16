import {
  BRANCHES, branchFromName, parseWorkbook, buildExport, isChanged, qty, badQty, todayKey, shiftDay,
} from './core.js';
import {
  state, bus, setValues, putGroup, editedIn, deleteDate, deleteAll, groupsOf, changedCount, getSettings, setSettings,
} from './store.js';
import { status, flush, testConnection, lastSyncError, pendingCount } from './sync.js';
import { listModels, pickModels, probeModels } from './gemini.js';
import { initScan } from './scan.js';

const XLSX = window.XLSX;
const UNRAR = 'https://cdn.jsdelivr.net/npm/node-unrar-js@2.0.2';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let branch = 'HO';
let view = [];          // row indexes currently shown in the Data table
let shown = 0;
let activeRow = null;
let flashCodes = null;
const PAGE = 300;

/* ---------- small helpers ---------- */
let toastTimer;
export function toast(text, bad = false) {
  const el = $('toast');
  el.textContent = text;
  el.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, bad ? 6000 : 3200);
}
function message(text, bad) {
  $('message').textContent = text;
  $('message').className = `meta${bad ? ' bad' : ''}`;
}
bus.addEventListener('savefail', () => toast('Could not save in this browser. Export before closing.', true));

/* ---------- navigation ---------- */
export function showView(name) {
  for (const el of document.querySelectorAll('.view')) el.hidden = el.id !== `view-${name}`;
  for (const b of document.querySelectorAll('#nav button')) b.classList.toggle('on', b.dataset.view === name);
  bus.dispatchEvent(new CustomEvent('view', { detail: { name, branch } }));
  if (name === 'activity') renderActivity();
  if (name === 'data') renderData();
}
$('nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) showView(b.dataset.view);
});

/* ---------- import ---------- */
async function unrar(buffer) {
  const [{ createExtractorFromData }, wasm] = await Promise.all([
    import(`${UNRAR}/+esm`),
    fetch(`${UNRAR}/dist/js/unrar.wasm`).then((r) => r.arrayBuffer()),
  ]);
  const extractor = await createExtractorFromData({ data: buffer, wasmBinary: wasm });
  return [...extractor.extract().files]
    .filter((f) => !f.fileHeader.flags.directory)
    .map((f) => ({ name: f.fileHeader.name, data: f.extraction }));
}
async function unzip(buffer) {
  const zip = await window.JSZip.loadAsync(buffer);
  return Promise.all(Object.values(zip.files).filter((f) => !f.dir)
    .map(async (f) => ({ name: f.name, data: await f.async('uint8array') })));
}
const isExcel = (name) => /\.(xlsx|xlsm|xls)$/i.test(name) && !/(^|[\\/])~\$/.test(name);

export async function loadFiles(files) {
  const incoming = []; // { target, group, rows, archive }
  const problems = [];
  message('Reading files…');
  for (const file of files) {
    try {
      const buffer = await file.arrayBuffer();
      const archive = /\.(zip|rar)$/i.test(file.name);
      const magic = String.fromCharCode(...new Uint8Array(buffer.slice(0, 2)));
      let entries;
      if (magic === 'Ra') entries = await unrar(buffer);
      else if (archive) entries = await unzip(buffer);
      else entries = [{ name: file.name, data: new Uint8Array(buffer) }];
      for (const entry of entries.filter((e) => isExcel(e.name)).sort((a, b) => a.name.localeCompare(b.name))) {
        const parsed = parseWorkbook(XLSX, entry.data, entry.name);
        if (!parsed.found) { problems.push(`${entry.name}: Product Code / Min / Max columns not found`); continue; }
        const named = branchFromName(file.name);
        const target = archive ? named : (parsed.headerBranch || named);
        if (parsed.headerBranch && parsed.headerBranch !== target) problems.push(`${entry.name}: columns are ${parsed.headerBranch} but file went to ${target}`);
        incoming.push({ target, group: parsed.rows[0]?.group || entry.name, rows: parsed.rows, archive: file.name });
      }
    } catch (error) {
      problems.push(`${file.name}: could not open (${error.message})`);
    }
  }
  const lost = incoming.reduce((n, i) => n + editedIn(i.target, i.group), 0);
  if (lost && !window.confirm(`${lost} edited parts will be replaced by the new files. Continue?`)) {
    message('Import cancelled');
    return;
  }
  const loaded = {};
  for (const item of incoming) {
    putGroup(item.target, item.group, item.rows, item.archive);
    loaded[item.target] = (loaded[item.target] || 0) + item.rows.length;
    branch = item.target;
  }
  const summary = Object.keys(loaded).length ? `Loaded ${Object.entries(loaded).map(([b, n]) => `${b}: ${n} parts`).join(', ')}` : 'No data loaded';
  fillGroups();
  renderData();
  message([summary, ...problems].join(' | '), problems.length > 0 || !Object.keys(loaded).length);
}

/* ---------- data view ---------- */
export function fillGroups(selected = '') {
  const groups = groupsOf(branch);
  $('group').innerHTML = `<option value="">All groups</option>${groups.map((g) => `<option>${esc(g)}</option>`).join('')}`;
  $('group').value = groups.includes(selected) ? selected : '';
}

function updateCounts() {
  const rows = state.rows[branch];
  $('counts').textContent = `${rows.length} parts · ${changedCount(branch)} changed`;
  for (const o of $('branch').options) o.textContent = `${o.value} (${state.rows[o.value].length})`;
}

function rowHtml(i) {
  const r = state.rows[branch][i];
  const cell = (key, orig) => `<td class="q${r[key] !== r[orig] ? ' changed' : ''}"><input data-i="${i}" data-k="${key}" inputmode="decimal" value="${esc(r[key])}" title="Original: ${esc(r[orig])}"></td>`;
  const flash = flashCodes && flashCodes.has(r.code) ? ' class="flash"' : '';
  return `<tr data-i="${i}"${flash}><td class="c-group">${esc(r.group)}</td><td>${esc(r.code)}</td><td>${esc(r.desc)}</td><td class="c-unit">${esc(r.unit)}</td>`
    + `<td class="n c-issue">${esc(r.issue)}</td><td class="n c-stock">${esc(r.stock)}</td>${cell('min', 'origMin')}${cell('max', 'origMax')}<td class="n c-pack">${esc(r.pack)}</td></tr>`;
}

function appendRows() {
  const end = Math.min(view.length, shown + PAGE);
  let html = '';
  for (let k = shown; k < end; k++) html += rowHtml(view[k]);
  $('rows').insertAdjacentHTML('beforeend', html);
  shown = end;
}

export function renderData() {
  $('branch').value = branch;
  const suffix = branch === 'HO' ? '' : ` ${branch}`;
  $('minHead').textContent = `Min${suffix}`;
  $('maxHead').textContent = `Max${suffix}`;
  const group = $('group').value;
  const query = $('search').value.trim().toLowerCase();
  const only = $('onlyChanged').checked;
  view = [];
  state.rows[branch].forEach((r, i) => {
    if (group && r.group !== group) return;
    if (query && !`${r.code} ${r.desc}`.toLowerCase().includes(query)) return;
    if (only && !isChanged(r)) return;
    view.push(i);
  });
  activeRow = null;
  shown = 0;
  $('rows').innerHTML = '';
  if (!view.length) {
    $('rows').innerHTML = `<tr><td colspan="9" class="empty">${state.rows[branch].length ? 'Nothing matches the filters.' : 'No data yet. Import a zip, rar or Excel file to begin.'}</td></tr>`;
  } else {
    appendRows();
  }
  updateCounts();
}

new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting && shown < view.length) appendRows();
}, { root: $('tablewrap'), rootMargin: '600px' }).observe($('sentinel'));

function setActive(tr) {
  if (!tr || tr === activeRow) return;
  activeRow?.classList.remove('active');
  activeRow = tr;
  tr.classList.add('active');
}
$('rows').addEventListener('focusin', (e) => setActive(e.target.closest('tr')));
$('rows').addEventListener('click', (e) => setActive(e.target.closest('tr[data-i]')));

$('rows').addEventListener('input', (e) => {
  const { i, k } = e.target.dataset;
  if (i === undefined) return;
  const row = state.rows[branch][Number(i)];
  const value = qty(e.target.value);
  const min = k === 'min' ? value : row.min;
  const max = k === 'max' ? value : row.max;
  e.target.classList.toggle('invalid', badQty(value));
  setValues(branch, row, min, max, 'manual');
  const orig = k === 'min' ? row.origMin : row.origMax;
  e.target.parentElement.classList.toggle('changed', row[k] !== orig);
  updateCounts();
});
$('rows').addEventListener('keydown', (e) => {
  const step = { Enter: 1, ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || !e.target.dataset.k) return;
  e.preventDefault();
  const column = [...$('rows').querySelectorAll(`input[data-k="${e.target.dataset.k}"]`)];
  const next = column[column.indexOf(e.target) + step];
  if (next) { next.focus(); next.select(); }
});

$('files').addEventListener('change', async (e) => { await loadFiles([...e.target.files]); e.target.value = ''; });
$('branch').addEventListener('change', (e) => { branch = e.target.value; fillGroups(); renderData(); });
$('group').addEventListener('change', renderData);
$('search').addEventListener('input', renderData);
$('onlyChanged').addEventListener('change', renderData);

function download(wb, name) { XLSX.writeFile(wb, name); }
const stamp = (key = todayKey()) => key.split('-').reverse().join('-');

$('export').addEventListener('click', () => {
  const onlyChanged = $('exportMode').value === 'changed';
  const invalid = BRANCHES.flatMap((b) => state.rows[b].filter(isChanged)
    .filter((r) => badQty(r.min) || badQty(r.max)).map((r) => `${b} ${r.code}`));
  if (invalid.length) { message(`Fix invalid quantities first: ${invalid.slice(0, 5).join(', ')}`, true); return; }
  const { wb, counts } = buildExport(XLSX, state.rows, onlyChanged ? isChanged : () => true);
  if (!BRANCHES.some((b) => counts[b])) { message(onlyChanged ? 'No changes yet.' : 'Load a file first.', true); return; }
  download(wb, `min max ${stamp()}.xlsx`);
  message(`Exported ${BRANCHES.map((b) => `${b}: ${counts[b]}`).join(', ')}`);
});

$('finishBtn').addEventListener('click', () => {
  const total = BRANCHES.reduce((n, b) => n + state.rows[b].length, 0);
  if (!total) { toast('There is no data to delete', true); return; }
  const changed = BRANCHES.reduce((n, b) => n + changedCount(b), 0);
  const sheet = getSettings().sheetUrl ? ' and from the Google Sheet' : '';
  if (!window.confirm(`Work finished?\n\n${changed ? `The Excel with ${changed} changed parts will be downloaded first.\n` : ''}Then ALL data will be deleted from this app${sheet}. This cannot be undone.`)) return;
  if (changed) {
    const { wb } = buildExport(XLSX, state.rows, isChanged);
    download(wb, `min max ${stamp()}.xlsx`);
  }
  deleteAll();
  fillGroups();
  renderData();
  toast(sheet ? 'Deleted. The Google Sheet is cleared when it syncs.' : 'All data deleted');
});

/* ---------- activity ---------- */
let actDay = todayKey(); // '' means all dates
function renderActivity() {
  $('actDate').value = actDay;
  for (const c of document.querySelectorAll('.chip')) {
    const d = c.dataset.day;
    c.classList.toggle('on', d === 'all' ? actDay === '' : actDay === shiftDay(todayKey(), Number(d)));
  }
  const loads = state.loads.filter((l) => !actDay || l.date === actDay);
  const changes = [];
  for (const b of BRANCHES) for (const r of state.rows[b]) if (isChanged(r) && (!actDay || r.changedOn === actDay)) changes.push({ b, r });
  changes.sort((x, y) => `${y.r.changedOn}${y.r.changedAt}`.localeCompare(`${x.r.changedOn}${x.r.changedAt}`));
  $('loadsTable').innerHTML = `<thead><tr><th>Date</th><th>Time</th><th>Branch</th><th>Group / file</th><th>Parts</th><th>Changed now</th><th>From</th></tr></thead><tbody>${
    loads.length ? loads.slice().reverse().map((l) => `<tr><td>${l.date}</td><td>${l.time}</td><td>${l.branch}</td><td>${esc(l.group)}</td><td class="n">${l.count}</td>`
      + `<td class="n">${state.rows[l.branch].filter((r) => r.group === l.group && isChanged(r)).length}</td><td>${esc(l.archive)}</td></tr>`).join('')
      : '<tr><td colspan="7" class="empty">No files were loaded on this date.</td></tr>'}</tbody>`;
  const shownChanges = changes.slice(0, 500);
  $('changesTable').innerHTML = `<thead><tr><th>Date</th><th>Time</th><th>Branch</th><th>Group</th><th>Code</th><th>Description</th><th>Min</th><th>Max</th><th>By</th></tr></thead><tbody>${
    shownChanges.length ? shownChanges.map(({ b, r }) => `<tr><td>${r.changedOn}</td><td>${r.changedAt || ''}</td><td>${b}</td><td>${esc(r.group)}</td><td>${esc(r.code)}</td><td>${esc(r.desc)}</td>`
      + `<td class="n">${esc(r.origMin)} → <b>${esc(r.min)}</b></td><td class="n">${esc(r.origMax)} → <b>${esc(r.max)}</b></td><td>${r.source === 'scan' ? 'Scan' : 'Manual'}</td></tr>`).join('')
      : '<tr><td colspan="9" class="empty">No changes on this date.</td></tr>'}</tbody>`;
  $('actMessage').textContent = `${loads.length} files loaded · ${changes.length} parts changed${changes.length > 500 ? ' (showing first 500)' : ''}`;
  $('actDelete').disabled = !actDay;
}
$('actDate').addEventListener('change', (e) => { actDay = e.target.value; renderActivity(); });
for (const c of document.querySelectorAll('.chip')) {
  c.addEventListener('click', () => { actDay = c.dataset.day === 'all' ? '' : shiftDay(todayKey(), Number(c.dataset.day)); renderActivity(); });
}
$('actExport').addEventListener('click', () => {
  const { wb, counts } = buildExport(XLSX, state.rows, (r) => isChanged(r) && (!actDay || r.changedOn === actDay));
  if (!BRANCHES.some((b) => counts[b])) { toast('No changes on this date', true); return; }
  download(wb, `min max ${stamp(actDay || todayKey())}.xlsx`);
});
$('actDelete').addEventListener('click', () => {
  if (!actDay) return;
  if (!window.confirm(`Delete everything loaded on ${actDay} and undo the changes made on that date?\nThe Google Sheet rows are removed too. This cannot be undone.`)) return;
  deleteDate(actDay);
  fillGroups();
  renderActivity();
  toast(`Deleted data for ${actDay}`);
});
$('actDeleteAll').addEventListener('click', () => {
  if (!window.confirm('Delete ALL loaded data and ALL changes, here and in the Google Sheet? This cannot be undone.')) return;
  if (!window.confirm('Are you sure? Everything will be erased.')) return;
  deleteAll();
  fillGroups();
  renderActivity();
  toast('All data deleted');
});

/* ---------- settings + sync pill ---------- */
function paintPill() {
  const pill = $('syncPill');
  pill.className = `pill ${status.kind}`;
  pill.querySelector('span').textContent = status.text;
}
bus.addEventListener('sync', paintPill);
paintPill();
$('syncPill').addEventListener('click', async () => {
  if (!getSettings().sheetUrl) { $('settings').showModal(); return; }
  await flush();
  const err = lastSyncError();
  toast(err ? `Sync failed: ${err}` : 'Backed up to Google Sheet', Boolean(err));
});

const settingsFields = {
  setKey: 'geminiKey', setModel: 'model', setModel2: 'modelSecondary', setModel3: 'modelBackup', setUrl: 'sheetUrl', setToken: 'sheetToken',
};
$('settingsBtn').addEventListener('click', () => {
  const s = getSettings();
  for (const [id, key] of Object.entries(settingsFields)) $(id).value = s[key];
  $('setCross').checked = Boolean(s.crossCheck);
  $('setMode').value = s.mode === 'accurate' ? 'accurate' : 'fast';
  $('setThreshold').value = String(s.threshold);
  if (![...$('setThreshold').options].some((o) => o.value === String(s.threshold))) $('setThreshold').value = '0.95';
  $('modelMsg').textContent = '';
  $('sheetMsg').textContent = '';
  $('settings').showModal();
});
function saveSettings() {
  setSettings({
    geminiKey: $('setKey').value.trim(),
    model: $('setModel').value.trim(),
    modelSecondary: $('setModel2').value.trim(),
    modelBackup: $('setModel3').value.trim(),
    crossCheck: $('setCross').checked,
    mode: $('setMode').value,
    threshold: Number($('setThreshold').value),
    sheetUrl: $('setUrl').value.trim(),
    sheetToken: $('setToken').value.trim(),
  });
}
$('settings').addEventListener('close', saveSettings);
$('listModels').addEventListener('click', async () => {
  saveSettings();
  const key = getSettings().geminiKey;
  if (!key) { $('modelMsg').textContent = 'Paste the API key first.'; return; }
  $('modelMsg').textContent = 'Checking…';
  try {
    const names = await listModels(key);
    $('models').innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
    $('modelMsg').textContent = `${names.length} models found. Click the Model box to choose.`;
  } catch (error) {
    $('modelMsg').textContent = `Key problem: ${error.message}`;
  }
});
$('autoModels').addEventListener('click', async () => {
  const key = $('setKey').value.trim();
  if (!key) { $('modelMsg').textContent = 'Paste the API key first.'; return; }
  $('autoModels').disabled = true;
  $('modelList').innerHTML = '';
  $('modelMsg').textContent = 'Checking…';
  try {
    const candidates = pickModels(await listModels(key), 10);
    const results = await probeModels(key, candidates, {
      want: 4, onNote: (t) => { $('modelMsg').textContent = t; },
    });
    $('modelList').innerHTML = results.map((r) => (r.ok
      ? `<div>✓ ${esc(r.name)} · reads photos · ${(r.ms / 1000).toFixed(1)}s</div>`
      : `<div>✗ ${esc(r.name)} · ${esc(r.error)}</div>`)).join('');
    const working = results.filter((r) => r.ok).map((r) => r.name);
    if (!working.length) { $('modelMsg').textContent = 'No model could read the test photo. Check the key.'; return; }
    [$('setModel').value, $('setModel2').value, $('setModel3').value] = [working[0], working[1] || '', working.slice(2).join(', ')];
    $('modelMsg').textContent = `${working.length} working models filled in. Change them if you like.`;
  } catch (error) {
    $('modelMsg').textContent = `Key problem: ${error.message}`;
  } finally {
    $('autoModels').disabled = false;
  }
});
$('testSheet').addEventListener('click', async () => {
  saveSettings();
  $('sheetMsg').textContent = 'Testing…';
  try {
    const r = await testConnection();
    $('sheetMsg').textContent = `Connected to "${r.sheet || 'sheet'}"`;
  } catch (error) {
    $('sheetMsg').textContent = `Failed: ${error.message}`;
  }
});
$('syncNow').addEventListener('click', async () => {
  saveSettings();
  $('sheetMsg').textContent = 'Syncing…';
  await flush();
  $('sheetMsg').textContent = lastSyncError() ? `Failed: ${lastSyncError()}` : `Done. ${pendingCount()} waiting.`;
});

/* ---------- scan hook-up ---------- */
initScan({
  toast,
  gotoData: (b, group) => {
    branch = b;
    flashCodes = new Set(state.rows[b].filter((r) => (!group || r.group === group) && isChanged(r) && r.source === 'scan' && r.changedOn === todayKey()).map((r) => r.code));
    fillGroups(group);
    $('onlyChanged').checked = true;
    showView('data');
    setTimeout(() => { flashCodes = null; }, 4000);
  },
});

bus.addEventListener('change', () => { if (!$('view-data').hidden) updateCounts(); });
window.loadFiles = loadFiles;
window.__app = { showView, renderData, fillGroups };
const firstWithData = BRANCHES.find((b) => state.rows[b].length);
if (firstWithData) branch = firstWithData;
fillGroups();
renderData();
