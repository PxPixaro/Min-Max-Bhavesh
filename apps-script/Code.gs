/**
 * Min Max Portal - Google Sheet backup.
 * Paste this into Extensions > Apps Script of the Google Sheet that should hold the backup,
 * change TOKEN, then Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
 */
const TOKEN = 'CHANGE-THIS-SECRET';

const HEADERS = {
  HO: ['Branch', 'Code', 'MinQty', 'MaxQty', 'Date', 'Time', 'Group', 'Source'],
  ABD: ['Branch', 'Code', 'Addon.F024', 'Addon.F025', 'Date', 'Time', 'Group', 'Source'],
  MH: ['Branch', 'Code', 'Addon.F034', 'Addon.F035', 'Date', 'Time', 'Group', 'Source'],
};

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return out({ ok: true, service: 'Min Max Portal backup' });
}

function sheetFor(ss, branch) {
  const header = HEADERS[branch];
  if (!header) throw new Error('Unknown branch ' + branch);
  let sheet = ss.getSheetByName(branch);
  if (!sheet) sheet = ss.insertSheet(branch);
  if (sheet.getRange(1, 1).getValue() !== header[0]) {
    sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  // Text format keeps codes such as 0123 and dates exactly as written.
  sheet.getRange('B:B').setNumberFormat('@');
  sheet.getRange('E:F').setNumberFormat('@');
  return sheet;
}

function codeRows(sheet) {
  const map = {};
  const last = sheet.getLastRow();
  if (last < 2) return map;
  const codes = sheet.getRange(2, 2, last - 1, 1).getValues();
  for (let i = 0; i < codes.length; i++) map[String(codes[i][0])] = i + 2;
  return map;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.token !== TOKEN) return out({ ok: false, error: 'Wrong token' });
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (req.ping) return out({ ok: true, sheet: ss.getName() });

    const branchCode = req.branchCode || 'HO0000';
    if (req.clearAll) {
      Object.keys(HEADERS).forEach(function (b) {
        const sheet = sheetFor(ss, b);
        if (sheet.getLastRow() > 1) sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS[b].length).clearContent();
      });
    }

    const byBranch = {};
    (req.upserts || []).forEach(function (u) { (byBranch[u.branch] = byBranch[u.branch] || { up: [], rm: [] }).up.push(u); });
    (req.removes || []).forEach(function (r) { (byBranch[r.branch] = byBranch[r.branch] || { up: [], rm: [] }).rm.push(r); });

    Object.keys(byBranch).forEach(function (b) {
      const sheet = sheetFor(ss, b);
      const rows = codeRows(sheet);
      const fresh = [];
      byBranch[b].up.forEach(function (u) {
        const values = [branchCode, String(u.code), u.min, u.max, u.date || '', u.time || '', u.group || '', u.source || ''];
        if (rows[u.code]) sheet.getRange(rows[u.code], 1, 1, values.length).setValues([values]);
        else fresh.push(values);
      });
      if (fresh.length) sheet.getRange(sheet.getLastRow() + 1, 1, fresh.length, fresh[0].length).setValues(fresh);

      const gone = [];
      byBranch[b].rm.forEach(function (r) { if (rows[r.code]) gone.push(rows[r.code]); });
      gone.sort(function (a, c) { return c - a; }).forEach(function (n) { sheet.deleteRow(n); });
    });

    SpreadsheetApp.flush();
    return out({ ok: true });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
