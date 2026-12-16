// App state, local persistence and the sync queue. Everything the UI reads lives here.
import { BRANCHES, isChanged, todayKey, timeKey } from './core.js';

const KEY = 'minmax-portal-v2';
const OLD_KEY = 'minmax-portal-v1';
export const bus = new EventTarget();

function blank() {
  return { rows: { HO: [], ABD: [], MH: [] }, loads: [], dirty: {}, clearAll: false };
}

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (saved && saved.rows) return { ...blank(), ...saved, rows: { ...blank().rows, ...saved.rows } };
    const old = JSON.parse(localStorage.getItem(OLD_KEY));
    if (old) {
      const state = blank();
      const day = todayKey();
      for (const b of BRANCHES) {
        state.rows[b] = (old[b] || []).map((r) => ({
          ...r, loaded: day, changedOn: isChanged(r) ? day : null, changedAt: null, source: isChanged(r) ? 'manual' : null,
        }));
      }
      return state;
    }
  } catch { /* storage unavailable or damaged: start empty */ }
  return blank();
}

export const state = read();

let timer = null;
export function saveNow() {
  clearTimeout(timer);
  timer = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
    return true;
  } catch {
    bus.dispatchEvent(new CustomEvent('savefail'));
    return false;
  }
}
export function save() {
  clearTimeout(timer);
  timer = setTimeout(saveNow, 400);
}
window.addEventListener('pagehide', saveNow);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

const emit = () => bus.dispatchEvent(new Event('change'));
export const keyOf = (branch, code) => `${branch}|${code}`;
const markDirty = (branch, code) => { state.dirty[keyOf(branch, code)] = 1; };

export function setValues(branch, row, min, max, source) {
  row.min = min;
  row.max = max;
  if (isChanged(row)) {
    row.changedOn = todayKey();
    row.changedAt = timeKey();
    row.source = source;
  } else {
    row.changedOn = null;
    row.changedAt = null;
    row.source = null;
  }
  markDirty(branch, row.code);
  save();
  emit();
  bus.dispatchEvent(new Event('dirty'));
}

export const groupsOf = (branch) => [...new Set(state.rows[branch].map((r) => r.group))];
export const changedCount = (branch) => state.rows[branch].filter(isChanged).length;

// Replace one group's rows in a branch (or add it). Returns how many edits were lost.
export function putGroup(branch, group, rows, archive) {
  const day = todayKey();
  const time = timeKey();
  const old = state.rows[branch].filter((r) => r.group === group);
  old.filter(isChanged).forEach((r) => markDirty(branch, r.code));
  const first = state.rows[branch].findIndex((r) => r.group === group);
  const rest = state.rows[branch].filter((r) => r.group !== group);
  const fresh = rows.map((r) => ({ ...r, loaded: day, changedOn: null, changedAt: null, source: null }));
  state.rows[branch] = first < 0 ? [...rest, ...fresh]
    : [...rest.slice(0, first), ...fresh, ...rest.slice(first)];
  state.loads = state.loads.filter((l) => !(l.branch === branch && l.group === group && l.date === day));
  state.loads.push({ date: day, time, branch, group, count: rows.length, archive: archive || '' });
  save();
  emit();
  bus.dispatchEvent(new Event('dirty'));
}

export function editedIn(branch, group) {
  return state.rows[branch].filter((r) => r.group === group && isChanged(r)).length;
}

// Remove everything loaded on `date` and undo changes made on that date.
export function deleteDate(date) {
  for (const b of BRANCHES) {
    for (const r of state.rows[b]) {
      if ((r.loaded === date || r.changedOn === date) && isChanged(r)) markDirty(b, r.code);
    }
    state.rows[b] = state.rows[b].filter((r) => r.loaded !== date);
    for (const r of state.rows[b]) {
      if (r.changedOn === date) {
        r.min = r.origMin;
        r.max = r.origMax;
        r.changedOn = null;
        r.changedAt = null;
        r.source = null;
      }
    }
  }
  state.loads = state.loads.filter((l) => l.date !== date);
  saveNow();
  emit();
  bus.dispatchEvent(new Event('dirty'));
}

export function deleteAll() {
  state.rows = { HO: [], ABD: [], MH: [] };
  state.loads = [];
  state.dirty = {};
  state.clearAll = true;
  saveNow();
  emit();
  bus.dispatchEvent(new Event('dirty'));
}

export function removeGroup(branch, group) {
  state.rows[branch].filter((r) => r.group === group && isChanged(r)).forEach((r) => markDirty(branch, r.code));
  state.rows[branch] = state.rows[branch].filter((r) => r.group !== group);
  state.loads = state.loads.filter((l) => !(l.branch === branch && l.group === group));
  saveNow();
  emit();
  bus.dispatchEvent(new Event('dirty'));
}

// Settings live apart from the data so deleting data never wipes API keys.
const SETTINGS = 'minmax-portal-settings';
const DEFAULTS = {
  // Tried in this order; if all are refused the app asks the key for its own model list.
  geminiKey: '', model: 'gemini-3.5-flash-lite', modelSecondary: 'gemini-3.8-flash', modelBackup: 'gemini-3.1-flash-lite, gemini-3.6-flash, gemini-3.5-flash',
  mode: 'fast', // fast: primary model first. accurate: secondary (strong) model first.
  crossCheck: false, threshold: 0.95, sheetUrl: '', sheetToken: '',
};
// The backup box may hold several models separated by commas; they are tried in order.
export const modelChain = (s = getSettings()) => {
  const first = s.mode === 'accurate' ? [s.modelSecondary, s.model] : [s.model, s.modelSecondary];
  return [...new Set([...first, s.modelBackup]
    .flatMap((m) => String(m || '').split(/[,\n;]+/)).map((m) => m.trim()).filter(Boolean))];
};
// The model used for a second opinion is always the one that did not read the page first.
export const opinionModel = (s = getSettings()) => String((s.mode === 'accurate' ? s.model : s.modelSecondary) || '').trim();
export function getSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS)) };
  } catch {
    return { ...DEFAULTS };
  }
}
export function setSettings(next) {
  try { localStorage.setItem(SETTINGS, JSON.stringify({ ...getSettings(), ...next })); } catch { /* ignore */ }
  bus.dispatchEvent(new Event('dirty'));
}
