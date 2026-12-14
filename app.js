import {
  BRANCHES, branchFromName, parseWorkbook, buildExport, isChanged, qty,
} from './core.js';

const XLSX = window.XLSX;
const UNRAR = 'https://cdn.jsdelivr.net/npm/node-unrar-js@2.0.2';
const STORE = 'minmax-portal-v1';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let data = { HO: [], ABD: [], MH: [] };
let branch = 'HO';

try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  if (saved) data = saved;
} catch { /* storage unavailable: start empty */ }

function save() {
  try {
    localStorage.setItem(STORE, JSON.stringify(data));
  } catch {
    message('ब्राउज़र में सेव नहीं हो पाया — पेज बंद करने से पहले Export कर लें।', true);
  }
}

function message(text, bad) {
  const el = $('message');
  el.textContent = text;
  el.className = bad ? 'bad' : '';
}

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
  return Promise.all(Object.values(zip.files)
    .filter((f) => !f.dir)
    .map(async (f) => ({ name: f.name, data: await f.async('uint8array') })));
}

const isExcel = (name) => /\.(xlsx|xlsm|xls)$/i.test(name) && !/(^|[\\/])~\$/.test(name);

export async function loadFiles(files) {
  const incoming = {};
  const problems = [];
  message('फाइलें पढ़ी जा रही हैं…');
  for (const file of files) {
    try {
      const buffer = await file.arrayBuffer();
      const archive = /\.(zip|rar)$/i.test(file.name);
      let entries;
      // Some ".zip" files are really RAR, so look at the first bytes.
      const magic = String.fromCharCode(...new Uint8Array(buffer.slice(0, 2)));
      if (magic === 'Ra') entries = await unrar(buffer);
      else if (archive) entries = await unzip(buffer);
      else entries = [{ name: file.name, data: new Uint8Array(buffer) }];

      for (const entry of entries.filter((e) => isExcel(e.name)).sort((a, b) => a.name.localeCompare(b.name))) {
        const parsed = parseWorkbook(XLSX, entry.data, entry.name);
        if (!parsed.found) {
          problems.push(`${entry.name}: Product Code / Min / Max कॉलम नहीं मिले`);
          continue;
        }
        const named = branchFromName(file.name);
        // A loose Excel file has no dated archive name, so trust its headers first.
        const target = archive ? named : (parsed.headerBranch || named);
        if (parsed.headerBranch && parsed.headerBranch !== target) {
          problems.push(`${entry.name}: कॉलम ${parsed.headerBranch} के हैं पर फाइल ${target} में गई`);
        }
        (incoming[target] ||= []).push(...parsed.rows);
      }
    } catch (error) {
      problems.push(`${file.name}: खुल नहीं पाई (${error.message})`);
    }
  }

  const loaded = [];
  for (const [target, rows] of Object.entries(incoming)) {
    const edits = data[target].filter(isChanged).length;
    if (edits && !window.confirm(`${target} में ${edits} बदलाव हैं। नई फाइल से बदल दें? बदलाव मिट जाएँगे।`)) continue;
    data[target] = rows;
    branch = target;
    loaded.push(`${target}: ${rows.length} पार्ट`);
  }
  save();
  fillGroups();
  render();
  const summary = loaded.length ? `लोड हुआ — ${loaded.join(', ')}` : 'कोई डेटा लोड नहीं हुआ';
  message([summary, ...problems].join(' | '), problems.length > 0 || !loaded.length);
}

function fillGroups() {
  const groups = [...new Set(data[branch].map((r) => r.group))];
  $('group').innerHTML = '<option value="">सभी ग्रुप</option>'
    + groups.map((g) => `<option>${esc(g)}</option>`).join('');
}

function counts() {
  const changed = data[branch].filter(isChanged).length;
  $('counts').textContent = `${data[branch].length} पार्ट · ${changed} बदले हुए`;
  for (const option of $('branch').options) {
    option.textContent = `${option.value} (${data[option.value].length})`;
  }
}

function render() {
  $('branch').value = branch;
  const suffix = branch === 'HO' ? '' : ` ${branch}`;
  $('minHead').textContent = `Min${suffix}`;
  $('maxHead').textContent = `Max${suffix}`;
  const group = $('group').value;
  const query = $('search').value.trim().toLowerCase();
  const only = $('onlyChanged').checked;
  const html = [];
  data[branch].forEach((r, i) => {
    if (group && r.group !== group) return;
    if (query && !`${r.code} ${r.desc}`.toLowerCase().includes(query)) return;
    if (only && !isChanged(r)) return;
    const input = (key, orig) => `<td class="q${r[key] !== r[orig] ? ' changed' : ''}">`
      + `<input data-i="${i}" data-k="${key}" inputmode="numeric" value="${esc(r[key])}" title="पहले: ${esc(r[orig])}"></td>`;
    html.push(`<tr><td>${esc(r.group)}</td><td>${esc(r.code)}</td><td>${esc(r.desc)}</td><td>${esc(r.unit)}</td>`
      + `<td class="n">${esc(r.issue)}</td><td class="n">${esc(r.stock)}</td>`
      + `${input('min', 'origMin')}${input('max', 'origMax')}<td class="n">${esc(r.pack)}</td></tr>`);
  });
  $('rows').innerHTML = html.join('')
    || '<tr><td colspan="9" class="empty">कोई डेटा नहीं। ऊपर से zip / rar फाइल चुनें।</td></tr>';
  counts();
}

$('files').addEventListener('change', async (e) => {
  await loadFiles([...e.target.files]);
  e.target.value = '';
});
$('branch').addEventListener('change', (e) => {
  branch = e.target.value;
  fillGroups();
  render();
});
$('group').addEventListener('change', render);
$('search').addEventListener('input', render);
$('onlyChanged').addEventListener('change', render);

$('rows').addEventListener('input', (e) => {
  const { i, k } = e.target.dataset;
  const row = data[branch][Number(i)];
  row[k] = qty(e.target.value);
  const orig = k === 'min' ? row.origMin : row.origMax;
  e.target.parentElement.classList.toggle('changed', row[k] !== orig);
  e.target.classList.toggle('invalid', row[k] !== '' && !(Number(row[k]) >= 0));
  save();
  counts();
});

// Enter / arrow keys move down or up the same column.
$('rows').addEventListener('keydown', (e) => {
  const step = { Enter: 1, ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || !e.target.dataset.k) return;
  e.preventDefault();
  const column = [...$('rows').querySelectorAll(`input[data-k="${e.target.dataset.k}"]`)];
  const next = column[column.indexOf(e.target) + step];
  if (next) { next.focus(); next.select(); }
});

$('export').addEventListener('click', () => {
  const onlyChanged = $('exportMode').value === 'changed';
  const invalid = BRANCHES.flatMap((b) => data[b].filter(isChanged)
    .filter((r) => [r.min, r.max].some((v) => v !== '' && !(Number(v) >= 0)))
    .map((r) => `${b} ${r.code}`));
  if (invalid.length) {
    message(`गलत क्वांटिटी ठीक करें: ${invalid.slice(0, 5).join(', ')}`, true);
    return;
  }
  const { wb, counts: n } = buildExport(XLSX, data, onlyChanged);
  if (!BRANCHES.some((b) => n[b])) {
    message(onlyChanged ? 'अभी कोई बदलाव नहीं है।' : 'पहले फाइल लोड करें।', true);
    return;
  }
  const today = new Date();
  const stamp = [today.getDate(), today.getMonth() + 1, today.getFullYear()]
    .map((v) => String(v).padStart(2, '0')).join('-');
  XLSX.writeFile(wb, `min max ${stamp}.xlsx`);
  message(`Export हुआ — ${BRANCHES.map((b) => `${b}: ${n[b]}`).join(', ')}`);
});

$('clear').addEventListener('click', () => {
  if (!window.confirm(`${branch} का लोड किया डेटा और बदलाव मिटा दें?`)) return;
  data[branch] = [];
  save();
  fillGroups();
  render();
});

window.loadFiles = loadFiles;
fillGroups();
render();
