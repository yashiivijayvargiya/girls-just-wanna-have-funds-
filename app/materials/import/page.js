'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { supabase } from '../../../lib/supabaseClient';
import { useBusiness } from '../../../lib/useBusiness';
import { categoriesFor, UNITS } from '../../../lib/templates';
import { parseAmount, round2 } from '../../../lib/amount';
import { parseBillText, guessPack, guessCategory, matchMaterial, compareToBill } from '../../../lib/billParser';
import { readPdfText, readImageText } from '../../../lib/readers';
import AmountInput from '../../../components/AmountInput';
import AppNav from '../../../components/AppNav';

let counter = 0;
const rid = () => `r${Date.now()}_${counter++}`;
const norm = (s) => String(s || '').trim().toLowerCase();
const today = () => new Date().toISOString().slice(0, 10);
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 };

export default function ImportBillPage() {
  const { session, settings, ready } = useBusiness();
  const [materials, setMaterials] = useState([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null); // { type: 'ok'|'err'|'info', text }
  const [bill, setBill] = useState({ supplier: '', date: today(), subtotal: '', extras: '', itemCount: null });
  const [rows, setRows] = useState([]);
  const [saving, setSaving] = useState(false);

  const currency = settings?.currency || '₹';
  const money = (n) => currency + round2(n).toLocaleString('en-IN');
  const categories = useMemo(() => categoriesFor(settings?.business_type), [settings]);
  const materialsById = useMemo(() => Object.fromEntries(materials.map((m) => [m.id, m])), [materials]);

  const loadMaterials = useCallback(async () => {
    if (!session?.user?.id) return;
    const { data, error } = await supabase.from('materials').select('*').eq('user_id', session.user.id).order('name');
    if (error) setNotice({ type: 'err', text: 'Could not load your materials: ' + error.message });
    else setMaterials(data || []);
  }, [session]);

  useEffect(() => {
    loadMaterials();
  }, [loadMaterials]);

  // ---------- reading ----------
  function ingest(raw, fromScreenshot) {
    const p = parseBillText(raw);
    if (!p.items.length) {
      setNotice({
        type: 'err',
        text: "I couldn't find any items in that. If you pasted text, make sure it includes the item names and prices. For a web page, press Ctrl+A then Ctrl+C on the whole order page. You can always add items by hand on the Materials page.",
      });
      return;
    }
    const fresh = p.items.map((it) => {
      const pack = guessPack(it.name, it.variant);
      const mt = matchMaterial(it.name, it.variant, materials);
      return {
        id: rid(), include: true, done: false, error: '',
        name: it.name, variant: it.variant,
        category: guessCategory(`${it.name} ${it.variant}`, categories),
        unit: pack.unit, packs: String(it.qty), perPack: String(pack.perPack), lineTotal: String(it.lineTotal),
        matchId: mt.exact ? mt.material.id : '',
        hint: !mt.exact && mt.score >= 0.7 ? mt.material : null,
      };
    });
    setRows((r) => [...r, ...fresh]);
    const extras =
      p.total != null && p.subtotal != null ? round2(p.total - p.subtotal) : p.shipping != null || p.tax != null || p.discount != null ? round2((p.shipping || 0) + (p.tax || 0) - (p.discount || 0)) : null;
    setBill((b) => ({
      ...b,
      subtotal: p.subtotal != null ? String(p.subtotal) : b.subtotal,
      extras: extras != null ? String(extras) : b.extras,
      date: p.date || b.date,
      itemCount: p.itemCount ?? b.itemCount,
    }));
    setNotice({
      type: fromScreenshot ? 'info' : 'ok',
      text: `Read ${fresh.length} item${fresh.length === 1 ? '' : 's'}.` + (fromScreenshot ? ' Screenshots are read by a free text reader that can mix up digits and often misses the small quantity circles, so check every line below.' : ' Check each line below before saving.'),
    });
    setText('');
  }

  async function onPdf(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy('Reading the PDF…');
    try {
      const t = await readPdfText(f);
      if (t.replace(/\s/g, '').length < 20) {
        setNotice({ type: 'err', text: 'This PDF has no readable text (it is probably a scan or a photo). Try the screenshot option, or add the items by hand on the Materials page.' });
      } else ingest(t, false);
    } catch (err) {
      setNotice({ type: 'err', text: 'Could not read that PDF: ' + (err.message || err) });
    }
    setBusy('');
  }

  async function onImage(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy('Reading the screenshot… (the first time it downloads the reader, which can take a minute)');
    try {
      const t = await readImageText(f, (pct) => setBusy(`Reading the screenshot… ${pct}%`));
      ingest(t, true);
    } catch (err) {
      setNotice({ type: 'err', text: 'Could not read that screenshot: ' + (err.message || err) });
    }
    setBusy('');
  }

  // ---------- the numbers ----------
  const update = (id, patch) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const open = rows.filter((r) => r.include && !r.done);
  const sumLines = round2(open.reduce((s, r) => s + parseAmount(r.lineTotal), 0));
  const billSubtotal = parseAmount(bill.subtotal);
  const extras = parseAmount(bill.extras);
  // share the extras out by price, using the bill's own subtotal so a partly-read bill doesn't pile it all on a few items
  const denom = billSubtotal > 0 && billSubtotal >= sumLines ? billSubtotal : sumLines;

  const calc = (r) => {
    const mat = r.matchId ? materialsById[r.matchId] : null;
    const units = parseAmount(r.packs) * parseAmount(r.perPack);
    const line = parseAmount(r.lineTotal);
    const share = denom > 0 ? (extras * line) / denom : 0;
    const total = line + share;
    return { units, line, share, total, perUnit: units > 0 ? total / units : 0, unit: mat ? mat.unit : r.unit };
  };

  const checks = compareToBill({
    lineTotals: rows.filter((r) => r.include).map((r) => parseAmount(r.lineTotal)),
    qtys: rows.filter((r) => r.include).map((r) => parseAmount(r.packs)),
    subtotal: billSubtotal,
    itemCount: bill.itemCount,
  });

  // ---------- saving ----------
  async function saveAll() {
    const todo = rows.filter((r) => r.include && !r.done);
    if (!todo.length) return setNotice({ type: 'err', text: 'There is nothing selected to save.' });
    const bad = todo.find((r) => !(calc(r).units > 0) || (!r.matchId && !r.name.trim()));
    if (bad) return setNotice({ type: 'err', text: `"${bad.name || 'One line'}" needs a name and a quantity above zero before it can be saved.` });
    setSaving(true);
    setNotice(null);
    const uid = session.user.id;
    const local = new Map(materials.map((m) => [m.id, { ...m }]));
    const keyToId = new Map();
    let created = 0, added = 0, failed = 0;
    for (const r of todo) {
      try {
        const c = calc(r);
        let mat = r.matchId ? local.get(r.matchId) : null;
        if (!mat) {
          const key = `${norm(r.name)}|${norm(r.variant)}`;
          const id = keyToId.get(key);
          mat = id ? local.get(id) : [...local.values()].find((m) => norm(m.name) === norm(r.name) && norm(m.variant) === norm(r.variant)) || null;
        }
        let materialId;
        if (mat) {
          const oldStock = Number(mat.stock) || 0;
          const newStock = oldStock + c.units;
          const newCost = oldStock > 0 ? (oldStock * Number(mat.unit_cost) + c.total) / newStock : c.total / c.units;
          const { error } = await supabase.from('materials').update({ stock: newStock, unit_cost: newCost, updated_at: new Date().toISOString() }).eq('id', mat.id);
          if (error) throw error;
          local.set(mat.id, { ...mat, stock: newStock, unit_cost: newCost });
          materialId = mat.id;
          added++;
        } else {
          const { data, error } = await supabase
            .from('materials')
            .insert({ user_id: uid, name: r.name.trim(), variant: r.variant.trim(), category: r.category || 'Other', unit: r.unit, stock: c.units, unit_cost: c.total / c.units })
            .select()
            .single();
          if (error) throw error;
          local.set(data.id, data);
          keyToId.set(`${norm(r.name)}|${norm(r.variant)}`, data.id);
          materialId = data.id;
          created++;
        }
        const { error: pErr } = await supabase.from('purchases').insert({
          user_id: uid, material_id: materialId, purchase_date: bill.date || today(), supplier: bill.supplier.trim(),
          packs: parseAmount(r.packs), units_per_pack: parseAmount(r.perPack), units: c.units,
          paid: c.line, extra_cost: round2(c.share), total_cost: c.total,
        });
        if (pErr) throw pErr;
        update(r.id, { done: true, error: '' });
      } catch (err) {
        failed++;
        update(r.id, { error: err.message || String(err) });
      }
    }
    setSaving(false);
    await loadMaterials();
    setNotice(
      failed
        ? { type: 'err', text: `Saved ${created + added}, but ${failed} line${failed === 1 ? '' : 's'} failed (see the red messages). The saved ones are marked, so you can fix the rest and press Save again without making duplicates.` }
        : { type: 'ok', text: `Saved. ${created} new material${created === 1 ? '' : 's'} and ${added} added to what you already had. Stock and costs are updated.` }
    );
  }

  if (!ready) return <p className="muted" style={{ padding: 40 }}>Loading…</p>;

  const noteClass = notice?.type === 'ok' ? 'msg-ok' : notice?.type === 'err' ? 'msg-err' : 'muted';

  return (
    <div className="wrap">
      <AppNav active="materials" />
      <h1 className="page-title">Import a bill</h1>
      <p className="page-sub">
        Bring in a supplier bill and the app reads the items, quantities and prices for you, then you check them before anything is saved. It works for free, right in your browser, and nothing is sent to anyone.
      </p>

      <div className="card">
        <h2>1. Bring in the bill</h2>
        <div className="callout" style={{ marginBottom: 14 }}>
          <strong>Most accurate:</strong> open the supplier&apos;s order page, press <strong>Ctrl+A</strong> then <strong>Ctrl+C</strong> (on a phone: select all and copy), and paste below. Even items you would have to scroll to are included.
        </div>
        <label>Paste the bill text</label>
        <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste here…" style={{ width: '100%', fontFamily: 'inherit' }} />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' }}>
          <button type="button" className="btn btn-primary" disabled={!text.trim() || !!busy} onClick={() => ingest(text, false)}>Read this text</button>
          <label className="btn btn-ghost" style={{ margin: 0, cursor: busy ? 'default' : 'pointer' }}>
            Upload a PDF bill
            <input type="file" accept="application/pdf" onChange={onPdf} disabled={!!busy} style={{ display: 'none' }} />
          </label>
          <label className="btn btn-ghost" style={{ margin: 0, cursor: busy ? 'default' : 'pointer' }}>
            Upload a screenshot
            <input type="file" accept="image/*" onChange={onImage} disabled={!!busy} style={{ display: 'none' }} />
          </label>
        </div>
        {busy && <p className="muted" style={{ marginTop: 10 }}>{busy}</p>}
        {notice && <p className={noteClass} style={{ marginTop: 10, lineHeight: 1.6 }}>{notice.text}{notice.type === 'ok' && rows.every((r) => r.done) && rows.length > 0 && <> <Link href="/materials">See your materials</Link></>}</p>}
      </div>

      {rows.length > 0 && (
        <>
          <div className="card">
            <h2>2. About this bill</h2>
            <form onSubmit={(e) => e.preventDefault()}>
              <div><label>Supplier (optional)</label><input value={bill.supplier} onChange={(e) => setBill({ ...bill, supplier: e.target.value })} /></div>
              <div><label>Date</label><input type="date" value={bill.date} onChange={(e) => setBill({ ...bill, date: e.target.value })} /></div>
              <div><label>Bill subtotal (items only)</label><AmountInput value={bill.subtotal} onChange={(v) => setBill({ ...bill, subtotal: v })} /></div>
              <div><label>Shipping, tax and other extras</label><AmountInput value={bill.extras} onChange={(v) => setBill({ ...bill, extras: v })} /></div>
            </form>
            <p className="muted" style={{ marginTop: 10 }}>The extras are shared out across the items by price, so each item&apos;s cost includes its fair share of shipping.</p>
            {checks.map((c, i) => (
              <p key={i} className={c.level === 'ok' ? 'msg-ok' : 'msg-err'} style={{ marginTop: 8, lineHeight: 1.6 }}>{c.text}</p>
            ))}
          </div>

          <div className="card">
            <h2>3. Check each item ({rows.length})</h2>
            {rows.map((r) => {
              const c = calc(r);
              const mat = r.matchId ? materialsById[r.matchId] : null;
              return (
                <div className="row-card" style={{ display: 'block', opacity: r.done ? 0.55 : 1 }} key={r.id}>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 }}>
                    <input type="checkbox" checked={r.include} disabled={r.done} onChange={(e) => update(r.id, { include: e.target.checked })} style={{ width: 'auto' }} aria-label="Include this item" />
                    <input value={mat ? mat.name : r.name} disabled={!!mat || r.done} onChange={(e) => update(r.id, { name: e.target.value })} aria-label="Item name" />
                    {r.done ? <span className="msg-ok">Saved</span> : <button type="button" className="line-remove" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>Remove</button>}
                  </div>
                  <div style={grid}>
                    <div>
                      <label>Add to a material you already have?</label>
                      <select value={r.matchId} disabled={r.done} onChange={(e) => update(r.id, { matchId: e.target.value })}>
                        <option value="">No, this is a new material</option>
                        {materials.map((m) => <option key={m.id} value={m.id}>{m.name}{m.variant ? ' — ' + m.variant : ''}</option>)}
                      </select>
                      {r.hint && !r.matchId && <div className="line-unit">Looks similar to <strong>{r.hint.name}{r.hint.variant ? ' — ' + r.hint.variant : ''}</strong>. Pick it above if it is the same thing.</div>}
                    </div>
                    <div><label>Size / colour / type</label><input value={mat ? mat.variant : r.variant} disabled={!!mat || r.done} onChange={(e) => update(r.id, { variant: e.target.value })} /></div>
                    <div>
                      <label>Category</label>
                      <select value={mat ? mat.category : r.category} disabled={!!mat || r.done} onChange={(e) => update(r.id, { category: e.target.value })}>
                        <option value="">Choose…</option>
                        {categories.map((cat) => <option key={cat} value={cat}>{cat}</option>)}
                      </select>
                    </div>
                    <div>
                      <label>Counted in</label>
                      <select value={mat ? mat.unit : r.unit} disabled={!!mat || r.done} onChange={(e) => update(r.id, { unit: e.target.value })}>
                        {UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
                      </select>
                    </div>
                  </div>
                  <div style={{ ...grid, marginTop: 10 }}>
                    <div><label>Packs bought</label><AmountInput value={r.packs} onChange={(v) => update(r.id, { packs: v })} disabled={r.done} /></div>
                    <div><label>Units in each pack ({c.unit})</label><AmountInput value={r.perPack} onChange={(v) => update(r.id, { perPack: v })} disabled={r.done} /></div>
                    <div><label>Paid for this line</label><AmountInput value={r.lineTotal} onChange={(v) => update(r.id, { lineTotal: v })} disabled={r.done} /></div>
                  </div>
                  <div className="meta" style={{ marginTop: 10 }}>
                    {c.units > 0 ? <>= <strong>{round2(c.units)} {c.unit}</strong> at <strong>{money(c.perUnit)} each</strong>{c.share > 0 ? ` (includes ${money(c.share)} of shipping and extras)` : ''}</> : 'Enter how many you got.'}
                  </div>
                  {r.error && <p className="msg-err" style={{ marginTop: 6 }}>{r.error}</p>}
                </div>
              );
            })}
            <div className="btn-row" style={{ alignItems: 'center' }}>
              <span className="muted">{open.length} item{open.length === 1 ? '' : 's'} selected · {money(sumLines)}</span>
              <button type="button" className="btn btn-primary" onClick={saveAll} disabled={saving || open.length === 0}>{saving ? 'Saving…' : `Save ${open.length} item${open.length === 1 ? '' : 's'} to my materials`}</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
