// Reads photos of printed stock sheets with Gemini and finds hand-written Min/Max corrections.
const API = 'https://generativelanguage.googleapis.com/v1beta';

export async function compressImage(file, maxSide = 1600, quality = 0.8) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not read the photo'))), 'image/jpeg', quality);
  });
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const norm = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- HTTP with retry ---------- */

const short = (s) => String(s).replace(/\s+/g, ' ').slice(0, 110);

const TIMEOUT_MS = 50000;

async function call(url, apiKey, init, { tries = 2, onNote, label = '' } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    // A model that does not answer in 50 seconds is dropped so the next model can try.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal, headers: { ...init?.headers, 'x-goog-api-key': apiKey } });
      if (response.ok) return await response.json();
    } catch (error) {
      if (error.name === 'AbortError') throw Object.assign(new Error(`${label || 'Model'} took more than ${TIMEOUT_MS / 1000}s`), { status: 0 });
      throw error;
    } finally {
      clearTimeout(timer);
    }
    let message = `${response.status}`;
    let retrySeconds = 0;
    try {
      const body = (await response.json()).error;
      message = body?.message || message;
      const info = (body?.details || []).find((d) => d.retryDelay);
      retrySeconds = info ? parseFloat(info.retryDelay) || 0 : 0;
    } catch { /* keep status */ }
    last = Object.assign(new Error(message), {
      status: response.status,
      // A bad key or no permission will fail on every model, so do not try the next one.
      fatal: response.status === 401 || response.status === 403 || (response.status === 400 && /api key/i.test(message)),
    });
    if (!last.fatal && [429, 500, 503].includes(response.status) && attempt < tries - 1) {
      // A long wait means this model's free quota is used up: move on to the next model instead.
      const seconds = Math.max(3, Math.ceil(retrySeconds || 5));
      if (seconds > 20) throw last;
      onNote?.(`${label || 'Gemini'}: ${response.status === 429 ? 'rate limit' : 'busy'} (${short(message)}). Waiting ${seconds}s…`);
      await wait(seconds * 1000);
      continue;
    }
    throw last;
  }
  throw last;
}

/** Runs `run(model)` on each model in turn until one works. Resolves { model, value }. */
const cooldown = new Map();
const GONE =/no longer available|not found|not supported|deprecated|is not a valid model/i;

export async function withModels(models, run, onNote) {
  if (!models.length) throw Object.assign(new Error('No model is set. Add one in Settings.'), { unavailable: true });
  const failures = [];
  // A model that just timed out or hit its limit is skipped for 5 minutes, so every photo does not wait for it again.
  const live = models.filter((m) => !(cooldown.get(m) > Date.now()));
  for (const model of live.length ? live : models) {
    try {
      return { model, value: await run(model) };
    } catch (error) {
      if (error.fatal) throw error;
      if ([0, 429, 503].includes(error.status)) cooldown.set(model, Date.now() + 5 * 60 * 1000);
      failures.push({ model, error });
      onNote?.(`${model} failed (${short(error.message)}). Trying the next model…`);
    }
  }
  // `unavailable` means every model was refused as gone or unknown, so a fresh model list can fix it.
  throw Object.assign(new Error(failures.map((f) => `${f.model}: ${f.error.message}`).join(' | ')), {
    unavailable: failures.every((f) => f.error.status === 404 || GONE.test(f.error.message)),
  });
}

export async function listModels(apiKey) {
  const data = await call(`${API}/models?pageSize=200`, apiKey, { method: 'GET' }, { tries: 1 });
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /^gemini/.test(n));
}

/** Newest text/vision models first: higher version, then flash, then pro, then lite; stable before preview. */
export function pickModels(names, count = 3) {
  const skip = /image|tts|audio|live|embed|robotics|computer|learnlm|gemma|native|exp-/i;
  return names
    .filter((n) => !skip.test(n))
    .map((n) => {
      const v = n.match(/^gemini-(\d+(?:\.\d+)?)/);
      const family = /lite/.test(n) ? 2 : /flash/.test(n) ? 0 : /pro/.test(n) ? 1 : 3;
      return { n, v: v ? parseFloat(v[1]) : 0, family, preview: /preview|exp/.test(n) ? 1 : 0 };
    })
    .filter((m) => m.v > 0)
    .sort((a, b) => b.v - a.v || a.family - b.family || a.preview - b.preview || a.n.localeCompare(b.n))
    .slice(0, count)
    .map((m) => m.n);
}

// Models that accept a "thinking budget" answer much faster with thinking switched off.
// A model that rejects it is remembered and called without it.
const noThinkingConfig = new Set();

/**
 * Sends a tiny test photo ("47") to each model and keeps only those that really read images.
 * Stops once `want` models have worked. Resolves [{ name, ok, ms, error }].
 */
export async function probeModels(apiKey, names, { want = 3, onNote } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 100;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 240, 100);
  ctx.fillStyle = '#000';
  ctx.font = 'bold 72px sans-serif';
  ctx.fillText('47', 60, 78);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
  const schema = { type: 'OBJECT', properties: { number: { type: 'NUMBER' } }, required: ['number'] };
  const results = [];
  let good = 0;
  for (const name of names) {
    onNote?.(`Testing ${name} (${results.length + 1} of ${names.length})…`);
    const started = performance.now();
    try {
      const value = await Promise.race([
        generate({ apiKey, model: name, blob, prompt: 'Read the number written in the image. Return JSON.', schema, tries: 1 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('took more than 40 seconds')), 40000)),
      ]);
      const ok = Number(value.number) === 47;
      results.push({ name, ok, ms: Math.round(performance.now() - started), error: ok ? '' : 'did not read the test photo correctly' });
      if (ok) good += 1;
    } catch (error) {
      if (error.fatal) throw error;
      results.push({ name, ok: false, ms: Math.round(performance.now() - started), error: short(error.message) });
    }
    if (good >= want) break;
  }
  return results;
}

async function generate({ apiKey, model, blob, prompt, schema, onNote, tries = 2 }) {
  const data = await blobToBase64(blob);
  const send = (config) => call(`${API}/models/${encodeURIComponent(model)}:generateContent`, apiKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: 'image/jpeg', data } }] }],
      generationConfig: {
        temperature: 0, maxOutputTokens: 8192, responseMimeType: 'application/json', responseSchema: schema, ...config,
      },
    }),
  }, { onNote, label: model, tries });
  let result;
  if (noThinkingConfig.has(model)) {
    result = await send({});
  } else {
    try {
      result = await send({ thinkingConfig: { thinkingBudget: 0 } });
    } catch (error) {
      if (error.status !== 400 || error.fatal) throw error;
      noThinkingConfig.add(model);
      result = await send({});
    }
  }
  const text = (result.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) {
    throw new Error(result.promptFeedback?.blockReason ? `Blocked: ${result.promptFeedback.blockReason}` : 'The model returned nothing for this photo');
  }
  const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(clean);
}

/* ---------- one call per photo: the page's group + the hand-written changes ---------- */

const PAGE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    group: { type: 'STRING' },
    readable: { type: 'BOOLEAN' },
    issue: { type: 'STRING' },
    changes: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          code: { type: 'STRING' },
          min: { type: 'NUMBER', nullable: true },
          max: { type: 'NUMBER', nullable: true },
          confidence: { type: 'NUMBER' },
          note: { type: 'STRING' },
        },
        required: ['code', 'confidence'],
      },
    },
  },
  required: ['readable', 'changes'],
};

export function matchGroup(answer, groups) {
  const key = norm(answer);
  if (!key) return null;
  const exact = groups.find((g) => norm(g.name) === key || g.aliases.some((a) => norm(a) === key));
  return exact ? exact.name : null;
}

/**
 * The prompt asks only for ball-pen changes in the Min / Max columns. The page's part list is NOT sent:
 * the app matches the printed codes itself, which keeps every request small and fast.
 * groups: [{ name, aliases: [] }]. With `fixedGroup` the group question is skipped.
 */
export function pagePrompt(branch, groups, fixedGroup) {
  const suffix = branch === 'HO' ? '' : ` ${branch}`;
  const where = fixedGroup
    ? `The page belongs to the group "${fixedGroup}". Return group as "${fixedGroup}".`
    : `Also decide which group the page belongs to. The group name may be printed at the top, and the ItemGroup column repeats it on each row. Valid groups:\n${
      groups.map((g) => `- ${g.name}${g.aliases.length ? `  (also printed as: ${g.aliases.join(', ')})` : ''}`).join('\n')}\n`
      + 'Return group exactly as written after "- " above, or "" if none clearly matches.';
  return `This is a photo of one printed stock report page. Columns: Product Code, Description, Unit, Issue, Stock, "Min${suffix}", "Max${suffix}", STDPKG.

YOUR ONLY JOB: find numbers in the Min and Max columns that a person changed by hand with a ball pen (a printed number crossed out and a new one written, or a new number written over or next to it).
Ignore everything else: printed text, every other column, ticks, circles, underlines, stamps. Do not transcribe the page. If nothing was changed by hand, return an empty "changes" list.

For each row whose Min or Max was changed by hand, add to "changes":
- code: the printed Product Code of that row, copied exactly.
- min: the new hand-written Min, or null if Min was not changed.
- max: the new hand-written Max, or null if Max was not changed.
- confidence: 0 to 1, strict. Below 0.9 if a digit is unclear, the ink is smudged, or you are unsure of the row or column. 0.97 or more only when certain.
- note: a few words only if something is doubtful, otherwise "".

${where}
readable: false if the photo is too blurry, dark, cut off or tilted to read reliably.
issue: a few words explaining when readable is false or the group is unclear, otherwise "".`;
}

/** Reads one page. `models` is the fallback chain; pass a single-item array to force one model. */
export async function scanPage({ apiKey, models, blob, branch, groups = [], fixedGroup = '', onNote }) {
  const { model, value } = await withModels(models, (m) => generate({
    apiKey, model: m, blob, prompt: pagePrompt(branch, groups, fixedGroup), schema: PAGE_SCHEMA, onNote,
  }), onNote);
  return {
    model,
    group: fixedGroup || matchGroup(value.group, groups),
    raw: String(value.group || ''),
    readable: value.readable !== false,
    issue: String(value.issue || ''),
    items: Array.isArray(value.changes) ? value.changes : [],
  };
}

/* ---------- turning raw results into proposals ---------- */

const isQty = (v) => v === null || v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

/**
 * `entries` is [{ image, items }] for the photos of ONE group; `rows` are that group's rows.
 * `auto` proposals are certain enough to apply straight away; everything else needs a human look.
 */
// True when two normalised codes differ by at most one inserted, missing or changed character.
function withinOne(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (i === a.length && i === b.length) return true;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

export function classify(entries, rows, threshold) {
  const byCode = new Map(rows.map((r, i) => [norm(r.code), i]));
  // One handwriting slip (O for 0, a lost letter) still finds the part, but is always sent for a human check.
  const nearest = (code) => {
    const key = norm(code);
    if (key.length < 3) return undefined;
    let hit;
    for (const [other, index] of byCode) {
      if (withinOne(key, other)) {
        if (hit !== undefined) return undefined;
        hit = index;
      }
    }
    return hit;
  };
  const proposals = new Map();
  const unmatched = [];
  for (const { image, items } of entries) {
    for (const item of items) {
      let index = byCode.get(norm(item.code || ''));
      const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
      const guessed = index === undefined ? nearest(item.code || '') : undefined;
      if (guessed !== undefined) index = guessed;
      if (index === undefined) {
        if (unmatched.some((u) => norm(u.rawCode) === norm(item.code || '') && u.min === (item.min ?? null) && u.max === (item.max ?? null))) continue;
        unmatched.push({ rawCode: String(item.code || ''), min: item.min ?? null, max: item.max ?? null, confidence, note: item.note || '', image });
        continue;
      }
      const prior = proposals.get(index);
      const entry = {
        index, row: rows[index], min: item.min ?? null, max: item.max ?? null, confidence, note: item.note || '', image,
        flags: guessed !== undefined ? [`Code read as "${String(item.code).trim()}", matched to ${rows[index].code}`] : [],
      };
      if (prior) {
        const same = prior.min === entry.min && prior.max === entry.max;
        const best = entry.confidence > prior.confidence ? entry : prior;
        best.flags = [...new Set([...prior.flags, ...(same ? [] : ['Photos disagree'])])];
        proposals.set(index, best);
      } else {
        proposals.set(index, entry);
      }
    }
  }
  const auto = [];
  const review = [];
  for (const p of proposals.values()) {
    const row = p.row;
    const newMin = p.min === null ? row.min : p.min;
    const newMax = p.max === null ? row.max : p.max;
    if (newMin === row.min && newMax === row.max) continue;
    const flags = [...p.flags];
    if (!isQty(p.min) || !isQty(p.max)) flags.push('Not a valid quantity');
    else if (!Number.isInteger(newMin) || !Number.isInteger(newMax)) flags.push('Decimal quantity');
    if (typeof newMin === 'number' && typeof newMax === 'number' && newMin > newMax) flags.push('Min is more than Max');
    if (p.confidence < threshold) flags.push(`Confidence ${Math.round(p.confidence * 100)}%`);
    if (p.note) flags.push(p.note);
    const out = { ...p, newMin, newMax, flags };
    (flags.length ? review : auto).push(out);
  }
  return { auto, review, unmatched };
}

/** A proposal that is only doubtful because of its confidence number can be settled by a second opinion. */
export const needsSecondOpinion = (p) => p.flags.length > 0 && p.flags.every((f) => /^Confidence \d+%$/.test(f));

export function agrees(p, items) {
  const other = items.find((i) => norm(i.code || '') === norm(p.row.code));
  if (!other) return false;
  const min = other.min ?? null;
  const max = other.max ?? null;
  return min === p.min && max === p.max && (Number(other.confidence) || 0) >= 0.8;
}
