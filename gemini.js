// Reads photos of printed stock sheets with Gemini and finds hand-written Min/Max corrections.
const API = 'https://generativelanguage.googleapis.com/v1beta';

export async function compressImage(file, maxSide = 2000, quality = 0.85) {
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

const norm = (code) => String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');

export function buildPrompt(branch, rows) {
  const suffix = branch === 'HO' ? '' : ` ${branch}`;
  const list = rows.map((r) => `${r.code} | ${r.desc} | Min=${r.min} | Max=${r.max}`).join('\n');
  return `You are reading a photo of a printed stock report page. Columns: Product Code, Description, Unit, Issue, Stock, "Min${suffix}", "Max${suffix}", STDPKG.
A person has changed some Min or Max numbers by hand with a ball pen: a printed number crossed out and a new number written, or a new number written next to or over it.

Report ONLY the rows where hand-written ink changed the Min or Max value. Ignore printed numbers that were not touched, ticks, circles, underlines and other marks.
For each such row return:
- code: the exact Product Code copied from the list below (match the printed code on that row to this list).
- min: the final hand-written Min value, or null if Min was not changed.
- max: the final hand-written Max value, or null if Max was not changed.
- confidence: 0 to 1. Be strict: use less than 0.9 if any digit is unclear, the ink is smudged, the row alignment is uncertain, or you are not sure which column the number belongs to. Use 0.97 or more only when you are certain.
- note: a few words about anything doubtful, otherwise an empty string.

Valid products for this page (code | description | printed Min | printed Max):
${list}`;
}

const SCHEMA = {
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
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, apiKey, init, tries = 4) {
  let lastMessage = '';
  for (let attempt = 0; attempt < tries; attempt++) {
    const response = await fetch(url, { ...init, headers: { ...init?.headers, 'x-goog-api-key': apiKey } });
    if (response.ok) return response.json();
    let message = `${response.status}`;
    try { message = (await response.json()).error?.message || message; } catch { /* keep status */ }
    lastMessage = message;
    // Free tier returns 429 when you go too fast and 503 when the model is busy: wait and retry.
    if ([429, 500, 503].includes(response.status) && attempt < tries - 1) {
      await wait(3000 * (attempt + 1));
      continue;
    }
    throw new Error(message);
  }
  throw new Error(lastMessage);
}

export async function listModels(apiKey) {
  const data = await call(`${API}/models?pageSize=200`, apiKey, { method: 'GET' }, 1);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /^gemini/.test(n));
}

function parseJson(text) {
  const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const value = JSON.parse(clean);
  return Array.isArray(value) ? value : [];
}

export async function scanImage({ apiKey, model, blob, branch, rows }) {
  const data = await blobToBase64(blob);
  const body = {
    contents: [{ parts: [{ text: buildPrompt(branch, rows) }, { inlineData: { mimeType: 'image/jpeg', data } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
  };
  const result = await call(`${API}/models/${encodeURIComponent(model)}:generateContent`, apiKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const candidate = result.candidates?.[0];
  const text = (candidate?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new Error(result.promptFeedback?.blockReason ? `Blocked: ${result.promptFeedback.blockReason}` : 'The model returned nothing for this photo');
  return parseJson(text);
}

const isQty = (v) => v === null || v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

/**
 * Turns raw results from every photo into one proposal per product.
 * `auto` proposals are certain enough to apply straight away; everything else needs a human look.
 */
export function classify(perImage, rows, threshold) {
  const byCode = new Map(rows.map((r, i) => [norm(r.code), i]));
  const proposals = new Map();
  const unmatched = [];
  perImage.forEach((items, image) => {
    for (const item of items) {
      const index = byCode.get(norm(item.code || ''));
      const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
      if (index === undefined) {
        if (unmatched.some((u) => norm(u.rawCode) === norm(item.code || '') && u.min === (item.min ?? null) && u.max === (item.max ?? null))) continue;
        unmatched.push({ rawCode: String(item.code || ''), min: item.min ?? null, max: item.max ?? null, confidence, note: item.note || '', image });
        continue;
      }
      const prior = proposals.get(index);
      const entry = { index, min: item.min ?? null, max: item.max ?? null, confidence, note: item.note || '', image, flags: [] };
      if (prior) {
        const same = prior.min === entry.min && prior.max === entry.max;
        const best = entry.confidence > prior.confidence ? entry : prior;
        best.flags = [...new Set([...prior.flags, ...(same ? [] : ['Photos disagree'])])];
        proposals.set(index, best);
      } else {
        proposals.set(index, entry);
      }
    }
  });
  const auto = [];
  const review = [];
  for (const p of proposals.values()) {
    const row = rows[p.index];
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
