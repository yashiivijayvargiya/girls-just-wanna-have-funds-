// Pure helpers for the AI features: what gets indexed, how prompts are built,
// and how the model's answers are checked. No network here, so it is all testable.
import { productCosts, suggestPrice, pricingOptions } from './pricing';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ---- what the AI is allowed to "know" (materials and products only, never customers) ----
export function buildMaterialDoc(m, purchases = [], currency = '₹') {
  const name = `${m.name}${m.variant ? ' — ' + m.variant : ''}`;
  const recent = purchases
    .filter((p) => p.material_id === m.id)
    .sort((a, b) => String(b.purchase_date).localeCompare(String(a.purchase_date)))
    .slice(0, 3)
    .map((p) => `${p.purchase_date}: ${r2(p.units)} ${m.unit} for ${currency}${r2(p.total_cost)}${p.supplier ? ' from ' + p.supplier : ''}`);
  return [
    `Material: ${name}.`,
    `Category: ${m.category || 'uncategorised'}. Counted in ${m.unit}.`,
    `In stock: ${r2(m.stock)} ${m.unit}. Average cost: ${currency}${r2(m.unit_cost)} per ${m.unit}.`,
    recent.length ? `Recent purchases: ${recent.join('; ')}.` : 'No purchases logged yet.',
  ].join(' ');
}

export function buildProductDoc(p, lines, materialsById, settings) {
  const currency = settings?.currency || '₹';
  const parts = lines
    .map((l) => {
      const m = materialsById[l.material_id];
      return m ? `${r2(l.qty)} ${m.unit} of ${m.name}${m.variant ? ' (' + m.variant + ')' : ''}` : null;
    })
    .filter(Boolean);
  const costs = productCosts(p, lines, materialsById);
  const price = suggestPrice(costs.totalCost, pricingOptions(settings, p));
  return [
    `Product: ${p.name}.`,
    parts.length ? `Made with: ${parts.join(', ')}.` : 'No materials listed yet.',
    `Cost to make one: ${currency}${costs.totalCost} (materials ${currency}${costs.materialCost}, packaging ${currency}${costs.packagingCost}, wastage ${currency}${costs.wasteCost}, your time ${currency}${costs.labourCost}).`,
    price.ok ? `Suggested price: ${currency}${price.price}, profit ${currency}${price.profit} each.` : '',
    p.notes ? `Notes: ${p.notes}.` : '',
  ].filter(Boolean).join(' ');
}

// ---- describing a piece in words ----
export function splitDescription(text) {
  return String(text || '')
    .split(/\n|;|,|\s\+\s|\band\b|•|\u2022/i)
    .map((s) => s.replace(/^[\s\-–*]+/, '').trim())
    .filter((s) => s.length > 1)
    .slice(0, 10);
}

export function buildRecipePrompt(description, candidates) {
  const list = candidates
    .map((c) => `${c.id} | ${c.name}${c.variant ? ' — ' + c.variant : ''} | ${c.category || '-'} | counted in ${c.unit}`)
    .join('\n');
  return `You help a small handmade business work out what goes into a product.
The maker described a piece. Match each part they mention to the best material from the list below.

RULES
- Use ONLY material ids from the list. Never invent an id.
- "qty" is how many of that material's unit the piece uses (a number). If the maker gave a length such as 20cm and the material is counted in cm, qty is 20. If they gave a count, use the count.
- If a part has no good match in the list, do not guess: put the maker's words in "unmatched".
- If a size, colour or amount is unclear, still give your best match but set "confidence" to "low".
- Do not work out any prices. Another system does that.
- Reply with JSON only, in exactly this shape:
{"name": string, "lines": [{"material_id": string, "qty": number, "from": string, "confidence": "high" | "low"}], "unmatched": [string]}

MATERIALS (id | name | category | unit)
${list}

THE MAKER'S DESCRIPTION
${description}`;
}

export function parseJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ }
    }
  }
  return null;
}

// The model is never trusted: ids must exist, quantities must be sensible numbers.
export function validateRecipe(raw, candidates) {
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const out = { name: '', lines: [], unmatched: [] };
  if (!raw || typeof raw !== 'object') return null;
  out.name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
  const merged = new Map();
  for (const l of Array.isArray(raw.lines) ? raw.lines : []) {
    const qty = Number(l?.qty);
    if (!byId.has(l?.material_id) || !isFinite(qty) || qty <= 0 || qty > 100000) {
      if (l?.from) out.unmatched.push(String(l.from).slice(0, 120));
      continue;
    }
    const prev = merged.get(l.material_id);
    if (prev) { prev.qty = r2(prev.qty + qty); prev.from += ' + ' + String(l.from || '').slice(0, 80); }
    else merged.set(l.material_id, { material_id: l.material_id, qty: r2(qty), from: String(l.from || '').slice(0, 120), confidence: l.confidence === 'low' ? 'low' : 'high' });
  }
  out.lines = [...merged.values()];
  for (const u of Array.isArray(raw.unmatched) ? raw.unmatched : []) if (typeof u === 'string' && u.trim()) out.unmatched.push(u.trim().slice(0, 120));
  out.unmatched = [...new Set(out.unmatched)];
  return out;
}

// ---- asking questions about the business (RAG) ----
export function buildAskPrompt(question, docs, currency = '₹') {
  const context = docs.map((d, i) => `[${i + 1}] ${d.content}`).join('\n');
  return `You are the assistant inside a small handmade-business app. Answer the owner's question using ONLY the CONTEXT below, which comes from their own materials and products.

RULES
- If the context does not contain the answer, say you could not find it and suggest what to add (for example, log the purchase on the Materials page or add the product). Do not guess.
- Quote money and quantities exactly as written in the context. Do not invent numbers. Only add up numbers if it is a simple sum, and say so.
- The currency symbol is ${currency}.
- Be short and friendly. Mention which items you used.

CONTEXT
${context || '(nothing found)'}

QUESTION
${question}`;
}
