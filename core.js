// Parsing, branch detection and export rules. No DOM access here.
export const BRANCHES = ['HO', 'ABD', 'MH'];
export const BRANCH_CODE = 'HO0000';
export const EXPORT_HEADERS = {
  HO: ['Branch', 'Code', 'MinQty', 'MaxQty'],
  ABD: ['Branch', 'Code', 'Addon.F024', 'Addon.F025'],
  MH: ['Branch', 'Code', 'Addon.F034', 'Addon.F035'],
};

const pad = (n) => String(n).padStart(2, '0');
export const todayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const timeKey = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const shiftDay = (key, days) => {
  const [y, m, d] = key.split('-').map(Number);
  return todayKey(new Date(y, m - 1, d + days));
};

const hasWord = (name, word) => new RegExp(`(^|[^a-z])${word}([^a-z]|$)`, 'i').test(name);

// "09-12-2026" -> HO, "09-12-2026ABD" / "09-12-2026 -mh" -> ABD / MH
export function branchFromName(name) {
  const base = name.replace(/\.(zip|rar|xlsx|xlsm|xls)$/i, '');
  if (hasWord(base, 'abd')) return 'ABD';
  if (hasWord(base, 'mh')) return 'MH';
  return 'HO';
}

const text = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Number when it looks like one, otherwise the trimmed text.
export function qty(v) {
  const s = text(v);
  return s !== '' && Number.isFinite(Number(s)) ? Number(s) : s;
}

export const isChanged = (row) => row.min !== row.origMin || row.max !== row.origMax;
export const badQty = (v) => v !== '' && !(Number(v) >= 0);

export function parseWorkbook(XLSX, data, fileName) {
  const wb = XLSX.read(data, { type: 'array' });
  const group = fileName.replace(/^.*[\\/]/, '').replace(/\.(xlsx|xlsm|xls)$/i, '');
  const rows = [];
  let headerBranch = null;
  let found = false;
  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: true });
    let head = -1;
    let col = {};
    for (let r = 0; r < Math.min(grid.length, 10); r++) {
      const names = grid[r].map((v) => text(v).toLowerCase().replace(/[\s_.]+/g, ''));
      const find = (test) => names.findIndex(test);
      const c = {
        code: find((n) => n === 'productcode' || n === 'code'),
        ig: find((n) => n === 'itemgroup'),
        desc: find((n) => n === 'description'),
        unit: find((n) => n === 'unit'),
        min: find((n) => /^min/.test(n)),
        max: find((n) => /^max/.test(n)),
        issue: find((n) => n.startsWith('issue')),
        stock: find((n) => n.endsWith('stock')),
        pack: find((n) => n === 'stdpkg'),
      };
      if (c.code >= 0 && c.min >= 0 && c.max >= 0) {
        head = r;
        col = c;
        if (/abd$/.test(names[c.min])) headerBranch = 'ABD';
        else if (/mh$/.test(names[c.min])) headerBranch = 'MH';
        break;
      }
    }
    if (head < 0) continue;
    found = true;
    const at = (line, i) => (i >= 0 ? line[i] : '');
    for (let r = head + 1; r < grid.length; r++) {
      const line = grid[r];
      const code = text(line[col.code]);
      if (!code) continue;
      const min = qty(line[col.min]);
      const max = qty(line[col.max]);
      rows.push({
        group,
        code,
        ig: text(at(line, col.ig)),
        desc: text(at(line, col.desc)),
        unit: text(at(line, col.unit)),
        issue: text(at(line, col.issue)),
        stock: text(at(line, col.stock)),
        pack: text(at(line, col.pack)),
        min, max, origMin: min, origMax: max,
      });
    }
  }
  return { rows, headerBranch, found };
}

// One sheet per branch, in the layout of the "min max" template.
// `keep(row)` decides which rows are exported.
export function buildExport(XLSX, data, keep = () => true) {
  const wb = XLSX.utils.book_new();
  const counts = {};
  for (const branch of BRANCHES) {
    const rows = (data[branch] || []).filter(keep);
    counts[branch] = rows.length;
    const sheet = XLSX.utils.aoa_to_sheet([
      EXPORT_HEADERS[branch],
      ...rows.map((r) => [BRANCH_CODE, r.code, r.min, r.max]),
    ]);
    sheet['!cols'] = [{ wch: 10 }, { wch: 22 }, { wch: 13 }, { wch: 13 }];
    XLSX.utils.book_append_sheet(wb, sheet, branch);
  }
  return { wb, counts };
}
