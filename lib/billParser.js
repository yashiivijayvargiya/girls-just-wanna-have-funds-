// Reads the text of a supplier bill (copied from a web page, pulled out of a PDF,
// or recognised from a screenshot) into items, a subtotal and extra charges.
// Pure functions, no network: everything here runs free in the browser.

const CUR = '(?:INR|Rs\\.?|₹|\\$|€|£)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export const parseNum = (s) => {
  const n = Number(String(s ?? '').replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
};
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// "₹80.00", "₹80.00/ea", "INR ₹12,468.00", "80.00"  (a bare whole number is NOT a price)
function priceOnly(line) {
  let m = line.match(new RegExp(`^(?:${CUR}\\s*)+([\\d,]*\\d(?:\\.\\d{1,2})?)\\s*(\\/\\s*(?:ea|each|pc|pcs|piece|unit))?$`, 'i'));
  if (!m) m = line.match(/^([\d,]*\d\.\d{1,2})\s*(\/\s*(?:ea|each|pc|pcs|piece|unit))?$/i);
  return m ? { value: parseNum(m[1]), each: !!m[2] } : null;
}
const intOnly = (line) => (/^\d{1,4}$/.test(line) ? Number(line) : null);
const currencyOnly = (line) => /^(?:INR|Rs\.?|₹|\$|€|£)$/i.test(line);

const SUMMARY = /^(?:estimated\s+)?(sub\s*-?\s*total|grand\s*total|total|shipping|delivery|postage|freight|handling|taxes?|gst|igst|cgst|sgst|vat|discounts?|coupon|round(?:ing)?(?:\s*off)?|amount\s*(?:paid|due)|balance(?:\s*due)?)\b/i;

const NOISE = [
  /^(confirmed|order\s*(summary|details|#|number|no\b)|thank you|invoice|tax invoice|payment|customer|billing|shipping address|deliver(y|ed)\s+to|contact|email|phone|sku\b)/i,
  /\d{1,2}:\d{2}\s*(am|pm)?/i,
  /^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}$/,
  /^(description|qty|quantity|price|rate|amount|item|items|product|hsn|total price)$/i,
  /^(?:(?:sr\.?\s*no\.?|s\.?\s*no\.?|description|item|particulars|product|hsn|qty|quantity|rate|price|unit price|amount)\s*){2,}$/i,
];
const isNoise = (line) => NOISE.some((r) => r.test(line));

function amountOnLine(line) {
  const m = line.match(/([\d,]*\d(?:\.\d{1,2})?)\s*$/);
  return m ? parseNum(m[1]) : null;
}

// numbers at the end of a table row -> { qty, rate, total }
function resolveRow(tokens) {
  const vals = tokens.map((t) => parseNum(t));
  const isInt = (i) => !/\./.test(tokens[i]) && vals[i] >= 1 && vals[i] <= 9999;
  if (vals.length === 1) return { qty: 1, total: vals[0] };
  // find qty * rate = total anywhere in the row (handles extra tax columns)
  for (let k = vals.length - 1; k >= 2; k--) {
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        if (isInt(i) && Math.abs(vals[i] * vals[j] - vals[k]) <= 0.02 * Math.max(1, vals[k])) {
          return { qty: vals[i], rate: vals[j], total: vals[k] };
        }
      }
    }
  }
  if (vals.length === 2) {
    if (isInt(0)) return { qty: vals[0], rate: vals[1] / vals[0], total: vals[1] };
    const q = vals[0] > 0 ? Math.round(vals[1] / vals[0]) : 1;
    return { qty: Math.max(1, q), rate: vals[0], total: vals[1] };
  }
  return { qty: 1, total: vals[vals.length - 1] };
}

const NUMCELL = new RegExp(`^(?:${CUR}\\s*)?[\\d,]*\\d(?:\\.\\d{1,2})?\\s*%?$`, 'i');

function classify(line) {
  const sm = line.match(SUMMARY);
  if (sm) return { type: 'summary', label: sm[1].toLowerCase().replace(/\s+/g, '') };
  const p = priceOnly(line);
  if (p) return { type: 'price', ...p };
  const n = intOnly(line);
  if (n !== null) return { type: 'int', value: n };
  // table row: columns separated by 2+ spaces or tabs
  const cells = line.split(/\s{2,}|\t/).map((c) => c.trim()).filter(Boolean);
  if (cells.length >= 2) {
    let firstNum = cells.length;
    while (firstNum > 0 && NUMCELL.test(cells[firstNum - 1])) firstNum--;
    if (firstNum >= 1 && firstNum < cells.length) {
      // tax-rate columns like "18%" are not amounts, so leave them out
      const tokens = cells.slice(firstNum).filter((c) => !/%$/.test(c)).map((c) => c.replace(new RegExp(`^${CUR}\\s*`, 'i'), ''));
      if (tokens.length) return { type: 'row', name: cells.slice(0, firstNum).join(' '), tokens };
    }
  }
  // "Hoop Earrings Pack of 10 Pairs ₹80.00" (name and price on one line)
  const m = line.match(new RegExp(`^(.{3,}?)\\s+(?:${CUR}\\s*)([\\d,]*\\d(?:\\.\\d{1,2})?)$`, 'i')) || line.match(/^(.{3,}?)\s+([\d,]*\d\.\d{2})$/);
  if (m && /[a-z]/i.test(m[1])) return { type: 'row', name: m[1].trim(), tokens: [m[2]] };
  return { type: 'text' };
}

// "3 x Name", "Name x 3"  -> qty hint + cleaned name
function splitQtyFromName(name) {
  let m = name.match(/^(\d{1,3})\s*[x×]\s+(.+)$/i);
  if (m) return { name: m[2].trim(), qty: Number(m[1]) };
  m = name.match(/^(.+?)\s+[x×]\s*(\d{1,3})$/i);
  if (m) return { name: m[1].trim(), qty: Number(m[2]) };
  return { name, qty: null };
}

export function parseBillDate(lines, now = new Date()) {
  const mon = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  for (const line of lines.slice(0, 25)) {
    if (!(/\d{1,2}:\d{2}/.test(line) || /\b(date|ordered|placed|invoice|confirmed)\b/i.test(line) || /^\d{1,2}\s+[a-z]{3,9}\.?(,?\s*\d{4})?$/i.test(line) || /^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}$/.test(line))) continue;
    let m = line.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon}\\b\\.?(?:,?\\s*(\\d{4}))?`, 'i'));
    if (m) {
      const day = Number(m[1]);
      const month = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
      let year = m[3] ? Number(m[3]) : now.getFullYear();
      const d = new Date(Date.UTC(year, month, day));
      if (!m[3] && d.getTime() > now.getTime() + 86400000) d.setUTCFullYear(year - 1);
      if (!isNaN(d)) return d.toISOString().slice(0, 10);
    }
    m = line.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4}|\d{2})\b/);
    if (m) {
      const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1])));
      if (!isNaN(d) && Number(m[2]) <= 12) return d.toISOString().slice(0, 10);
    }
  }
  return null;
}

export function parseBillText(raw, { now = new Date() } = {}) {
  const lines = String(raw || '').replace(/\u00a0/g, ' ').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = { items: [], subtotal: null, shipping: null, tax: null, discount: null, total: null, itemCount: null, date: parseBillDate(lines, now) };
  let cur = null;
  let pendingInts = [];
  let inSummary = false;

  const finish = () => {
    const c = cur;
    cur = null;
    if (!c || c.total == null || !c.texts[0]) return;
    let qty = c.qty ?? null;
    if (c.each && c.each > 0) {
      const q = Math.round(c.total / c.each);
      if (q >= 1 && Math.abs(q * c.each - c.total) < 0.06 * Math.max(1, q)) qty = q;
    }
    if (qty == null) qty = c.ints.find((n) => n >= 1 && n <= 999) ?? 1;
    const sp = splitQtyFromName(c.texts[0]);
    if (sp.qty && (c.qty == null && !(c.each > 0))) qty = sp.qty;
    out.items.push({
      name: sp.name,
      variant: c.texts.slice(1).join(', '),
      qty: Math.max(1, Math.round(qty)),
      lineTotal: round2(c.total),
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const k = classify(line);

    if (k.type === 'summary') {
      finish();
      inSummary = true;
      let amount = amountOnLine(line.replace(/\b\d+\s*items?\b/i, ''));
      if (/(\d+)\s*items?/i.test(line) && /sub/.test(k.label)) out.itemCount = Number(line.match(/(\d+)\s*items?/i)[1]);
      if (amount === null) {
        let j = i + 1;
        while (j < lines.length && currencyOnly(lines[j])) j++;
        const p = j < lines.length ? priceOnly(lines[j]) : null;
        if (p && !p.each) { amount = p.value; i = j; }
      }
      if (amount !== null) {
        if (/^sub/.test(k.label)) out.subtotal = amount;
        else if (/^(shipping|delivery|postage|freight|handling)$/.test(k.label)) out.shipping = (out.shipping || 0) + amount;
        else if (/^(tax|taxes|gst|igst|cgst|sgst|vat)$/.test(k.label)) out.tax = (out.tax || 0) + amount;
        else if (/^(discount|discounts|coupon)$/.test(k.label)) out.discount = (out.discount || 0) + amount;
        else if (/^(total|grandtotal)$/.test(k.label)) out.total = amount;
      }
      continue;
    }
    if (inSummary) continue;

    if (k.type === 'row') {
      finish();
      const r = resolveRow(k.tokens);
      cur = { texts: [k.name], ints: pendingInts, rowType: true, total: r.total, qty: r.qty > 1 || k.tokens.length > 1 ? r.qty : null, each: r.qty > 1 ? r.rate : null };
      pendingInts = [];
    } else if (k.type === 'price') {
      if (!cur) continue;
      if (k.each) cur.each = k.value;
      else if (cur.total == null) { cur.total = k.value; finish(); }
    } else if (k.type === 'int') {
      if (cur && !(cur.rowType && cur.total != null)) cur.ints.push(k.value);
      else pendingInts.push(k.value);
    } else if (k.type === 'text') {
      if (isNoise(line)) continue;
      if (cur && cur.rowType && cur.total != null) cur.texts.push(line);
      else if (cur) cur.texts.push(line);
      else { cur = { texts: [line], ints: pendingInts, rowType: false, total: null, qty: null, each: null }; pendingInts = []; }
    }
  }
  finish();
  return out;
}

// ---- guessing helpers (the person always confirms these) ----
export function guessPack(name = '', variant = '') {
  const t = `${name} ${variant}`;
  let m;
  if ((m = t.match(/(?:pack|set|box|bag|lot)\s+of\s+(\d+)\s*(pairs?)?/i))) return { perPack: Number(m[1]), unit: m[2] ? 'pair' : 'piece' };
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*kg\b/i))) return { perPack: round2(Number(m[1]) * 1000), unit: 'g' };
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gram|grams)\b/i))) return { perPack: Number(m[1]), unit: 'g' };
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*ml\b/i))) return { perPack: Number(m[1]), unit: 'ml' };
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*cm\b/i))) return { perPack: Number(m[1]), unit: 'cm' };
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:m|mtr|mtrs|metre|metres|meter|meters)\b/i))) return { perPack: Number(m[1]), unit: 'm' };
  if ((m = t.match(/(\d+)\s*pairs?\b/i))) return { perPack: Number(m[1]), unit: 'pair' };
  if ((m = t.match(/(\d+)\s*(?:pcs?|pieces?|nos?|units?)\b/i))) return { perPack: Number(m[1]), unit: 'piece' };
  return { perPack: 1, unit: 'piece' };
}

const CATEGORY_RULES = [
  [/bead/i, 'Beads'],
  [/charm|pendant/i, 'Charms'],
  [/clasp|jump\s?ring|hook|earring|hoop|findings?|crimp|lobster|stud\b/i, 'Findings'],
  [/cord|wire|chain|thread|elastic|string/i, 'Cord & wire'],
  [/yarn|wool/i, 'Yarn'],
  [/stuffing|fibre\s?fill|fiber\s?fill|safety\s?eye|\beyes\b/i, 'Stuffing & eyes'],
  [/button|ribbon|key\s?ring|zipper/i, 'Notions'],
  [/\bwax\b|soy|paraffin/i, 'Wax'],
  [/fragrance|essential oil|\bdye\b|scent/i, 'Fragrance & dye'],
  [/\bjar\b|wick|container|\btin\b/i, 'Containers & wicks'],
  [/\bbox\b|pouch|packag|label|sticker|\bbag\b|wrap|\btag\b/i, 'Packaging'],
];
export function guessCategory(text, categories = []) {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(text) && categories.includes(cat)) return cat;
  return '';
}

const PACK_PHRASES = /(?:(?:pack|set|box|bag|lot)\s+of\s+\d+\s*(?:pairs?|pcs?|pieces?)?)|(?:\d+(?:\.\d+)?\s*(?:kg|gm|gms|gram|grams|g|ml|cm|mtr|metres?|meters?|pairs?|pcs?|pieces?|nos?|units?)\b)/gi;
const tokensOf = (name, variant) =>
  new Set(
    `${name} ${variant}`
      .toLowerCase()
      .replace(PACK_PHRASES, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((w) => w && !['a', 'the', 'and', 'of', 'for'].includes(w))
  );

// How alike a bill line is to a material you already have.
export function matchMaterial(name, variant, materials) {
  const a = tokensOf(name, variant);
  let best = { material: null, score: 0, exact: false };
  for (const m of materials) {
    const b = tokensOf(m.name, m.variant);
    const inter = [...a].filter((x) => b.has(x));
    const union = new Set([...a, ...b]);
    const diff = [...union].filter((x) => !(a.has(x) && b.has(x)));
    let score = union.size ? inter.length / union.size : 0;
    if (diff.some((w) => /\d/.test(w))) score = Math.min(score, 0.5); // 6mm vs 8mm are different things
    if (score > best.score) best = { material: m, score, exact: a.size > 0 && diff.length === 0 };
  }
  return best;
}

// Does what we read add up to what the bill says?
export function compareToBill({ lineTotals, qtys, subtotal, itemCount }) {
  const msgs = [];
  const sum = round2(lineTotals.reduce((s, n) => s + n, 0));
  const qtySum = qtys.reduce((s, n) => s + n, 0);
  if (subtotal > 0 && Math.abs(sum - subtotal) > 1) {
    msgs.push({
      level: 'warn',
      text:
        sum < subtotal
          ? `The lines add up to ${sum}, but the bill's subtotal is ${subtotal}. Some items are probably missing. Copy the whole page again, or paste the rest of the bill and read it too.`
          : `The lines add up to ${sum}, but the bill's subtotal is ${subtotal}. A price may have been read wrongly, or a line twice.`,
    });
  }
  if (itemCount > 0 && qtySum !== itemCount) {
    msgs.push({ level: 'warn', text: `The bill says ${itemCount} items, but the quantities here add up to ${qtySum}.` });
  }
  if (!msgs.length && lineTotals.length && subtotal > 0) msgs.push({ level: 'ok', text: `The lines add up to the bill's subtotal (${subtotal}).` });
  return msgs;
}

// Rebuilds readable lines from the pieces of text a PDF reader gives us.
export function pdfItemsToLines(items) {
  const rows = [];
  const sorted = items.filter((i) => i.str && i.str.trim() !== '' || i.str === ' ').slice().sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);
  for (const it of sorted) {
    const y = it.transform[5];
    const row = rows.find((r) => Math.abs(r.y - y) <= 3);
    if (row) row.items.push(it);
    else rows.push({ y, items: [it] });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows
    .map((r) => {
      const its = r.items.sort((a, b) => a.transform[4] - b.transform[4]);
      let s = '';
      let endX = null;
      for (const it of its) {
        const x = it.transform[4];
        if (endX !== null) {
          const gap = x - endX;
          s += gap > 14 ? '  ' : gap > 1.2 && !s.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '';
        }
        // PDF readers send the empty space between table columns as a wide blank piece.
        // A wide blank means "next column", so keep it as a double space.
        if (it.str.trim() === '') s += (it.width || 0) > 14 ? '  ' : ' ';
        else s += it.str;
        endX = x + (it.width || 0);
      }
      return s.replace(/[ \t]+$/g, '').replace(/^\s+/, '');
    })
    .filter((l) => l.trim() !== '')
    .join('\n');
}
