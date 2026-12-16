// Backs up every change to a Google Sheet through the Apps Script web app in apps-script/Code.gs.
import { BRANCH_CODE, isChanged } from './core.js';
import { state, saveNow, getSettings, bus, keyOf } from './store.js';

let running = false;
let lastError = '';
let timer = null;
export const status = { kind: 'off', text: 'Sheet backup off' };

function setStatus(kind, text) {
  status.kind = kind;
  status.text = text;
  bus.dispatchEvent(new Event('sync'));
}

export const pendingCount = () => Object.keys(state.dirty).length + (state.clearAll ? 1 : 0);

function refreshStatus() {
  const { sheetUrl } = getSettings();
  if (!sheetUrl) return setStatus('off', 'Sheet backup off');
  if (running) return setStatus('busy', 'Syncing…');
  const n = pendingCount();
  if (lastError) return setStatus('error', `Sync failed · ${n} waiting`);
  if (!navigator.onLine) return setStatus('wait', `Offline · ${n} waiting`);
  return n ? setStatus('wait', `${n} waiting`) : setStatus('ok', 'Backed up');
}

async function post(payload) {
  const { sheetUrl } = getSettings();
  const body = JSON.stringify(payload);
  const response = await fetch(sheetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body,
    keepalive: body.length < 60000,
  });
  const json = await response.json();
  if (!json.ok) throw new Error(json.error || 'Sheet rejected the update');
  return json;
}

export async function testConnection() {
  const { sheetToken } = getSettings();
  return post({ token: sheetToken, ping: true });
}

export async function flush() {
  const { sheetUrl, sheetToken } = getSettings();
  if (!sheetUrl || running) return refreshStatus();
  if (!pendingCount()) return refreshStatus();
  if (!navigator.onLine) return refreshStatus();
  running = true;
  refreshStatus();
  try {
    if (state.clearAll) {
      await post({ token: sheetToken, branchCode: BRANCH_CODE, clearAll: true });
      state.clearAll = false;
    }
    const keys = Object.keys(state.dirty);
    for (let i = 0; i < keys.length; i += 300) {
      const upserts = [];
      const removes = [];
      const chunk = keys.slice(i, i + 300);
      for (const key of chunk) {
        const [branch, ...rest] = key.split('|');
        const code = rest.join('|');
        const row = state.rows[branch].find((r) => r.code === code);
        if (row && isChanged(row)) {
          upserts.push({
            branch, code, min: row.min, max: row.max, date: row.changedOn, time: row.changedAt,
            group: row.group, source: row.source,
          });
        } else {
          removes.push({ branch, code });
        }
      }
      await post({ token: sheetToken, branchCode: BRANCH_CODE, upserts, removes });
      // Only forget keys that were not edited again while the request was in flight.
      for (const key of chunk) {
        const [branch, ...rest] = key.split('|');
        const row = state.rows[branch].find((r) => r.code === rest.join('|'));
        const sent = upserts.find((u) => keyOf(u.branch, u.code) === key);
        if (!sent || (row && row.min === sent.min && row.max === sent.max)) delete state.dirty[key];
      }
    }
    lastError = '';
  } catch (error) {
    lastError = error.message || 'Network error';
  } finally {
    running = false;
    saveNow();
    refreshStatus();
  }
  return lastError;
}

export const lastSyncError = () => lastError;

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(flush, 1500);
}

bus.addEventListener('dirty', () => { refreshStatus(); schedule(); });
window.addEventListener('online', flush);
window.addEventListener('offline', refreshStatus);
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
setInterval(() => { if (pendingCount()) flush(); }, 60000);
refreshStatus();
setTimeout(flush, 2000);
