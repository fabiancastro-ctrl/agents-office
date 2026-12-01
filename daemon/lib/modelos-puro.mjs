// Oficina de Agentes · modelos y esfuerzo: la parte pura (sin archivos ni estado), compartida con coordinador-puro.mjs.
// Opus, Sonnet y Haiku siempre están; los demás los guarda Claude Code en el .claude.json de la cuenta
// (`additionalModelOptionsCache`); modelos.mjs los lee.

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BASE_MODELS = [
  { value: 'opus', label: 'Opus', description: 'Opus · razonamiento profundo' },
  { value: 'sonnet', label: 'Sonnet', description: 'Sonnet · equilibrio entre calidad y costo' },
  { value: 'haiku', label: 'Haiku', description: 'Haiku · el más rápido y barato' }
];
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
// A value ends up as an argv item of `claude --model`: only plain characters, never a leading dash.
const SAFE_RE = /^[a-z0-9][a-z0-9._:[\]-]{0,79}$/;
const clean = v =>
  String(v ?? '')
    .trim()
    .toLowerCase();
const text = (v, max) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

// The extra models of one parsed .claude.json: [{ value, label, description }] (value = short alias when the entry is just
// its family, otherwise the full name). Broken or missing data gives [].
function parseModels(json) {
  const raw = json && typeof json === 'object' ? json.additionalModelOptionsCache : null;
  const out = [];
  const seen = new Set(BASE_MODELS.map(m => m.value));
  for (const x of Array.isArray(raw) ? raw : []) {
    const full = clean(x?.value);
    if (!SAFE_RE.test(full)) continue;
    const label = text(x?.label, 40) || full;
    const family = FAMILIES.find(f => full.startsWith(`claude-${f}-`));
    // The alias only when the label is the bare family name; two versions of one family keep their full names.
    let value = family && clean(label) === family && !seen.has(family) ? family : full;
    if (seen.has(value)) continue;
    seen.add(value);
    // Fable is for special cases (the most expensive one): `special` lets every selector mark it and put it last.
    out.push({ value, label, description: text(x?.description, 200), full, special: family === 'fable' });
  }
  return out.sort((a, b) => Number(a.special) - Number(b.special));
}

const withoutFull = ({ value, label, description, special }) =>
  special ? { value, label, description, special } : { value, label, description };
const listOf = extra => [...BASE_MODELS, ...extra.map(withoutFull)];

// A choice (alias or full name, any case) → the value of the list, or '' when it is not there or is not a safe string.
function pickModel(v, extra = []) {
  const c = clean(v);
  if (!SAFE_RE.test(c)) return '';
  for (const m of BASE_MODELS) if (m.value === c) return m.value;
  for (const m of extra) if (m.value === c || m.full === c) return m.value;
  return '';
}
const normEffort = v => {
  const c = clean(v);
  return EFFORTS.includes(c) ? c : '';
};

export { BASE_MODELS, EFFORTS, listOf, normEffort, parseModels, pickModel };
