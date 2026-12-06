'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { supabase } from '../../lib/supabaseClient';
import { useBusiness } from '../../lib/useBusiness';
import { productCosts, suggestPrice, pricingOptions } from '../../lib/pricing';
import { parseAmount, round2 } from '../../lib/amount';
import AmountInput from '../../components/AmountInput';
import AppNav from '../../components/AppNav';

let counter = 0;
const rid = () => `a${Date.now()}_${counter++}`;

async function callAI(path, body) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Something went wrong. Please try again.');
  return json;
}

const EXAMPLE_PIECE = '5 x 6mm pink glass beads, 2 gold star charms, 20cm elastic cord, 1 clasp';
const EXAMPLE_QUESTIONS = ['Which materials am I running low on?', 'What did I pay for my star charms last time?', 'Which products use pink beads?'];

export default function AssistantPage() {
  const { session, settings, ready } = useBusiness();
  const [materials, setMaterials] = useState([]);
  const [usage, setUsage] = useState(null);

  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);

  const [desc, setDesc] = useState('');
  const [recipeBusy, setRecipeBusy] = useState(false);
  const [recipeErr, setRecipeErr] = useState('');
  const [recipe, setRecipe] = useState(null); // { name, lines:[{id,material_id,qty,from,confidence}], unmatched }
  const [minutes, setMinutes] = useState('');
  const [saveMsg, setSaveMsg] = useState(null);

  const [question, setQuestion] = useState('');
  const [askBusy, setAskBusy] = useState(false);
  const [askErr, setAskErr] = useState('');
  const [answer, setAnswer] = useState(null);

  const currency = settings?.currency || '₹';
  const money = (n) => currency + round2(n).toLocaleString('en-IN');
  const materialsById = useMemo(() => Object.fromEntries(materials.map((m) => [m.id, m])), [materials]);

  const loadMaterials = useCallback(async () => {
    if (!session?.user?.id) return;
    const { data } = await supabase.from('materials').select('*').eq('user_id', session.user.id).order('name');
    setMaterials(data || []);
  }, [session]);
  useEffect(() => { loadMaterials(); }, [loadMaterials]);

  async function sync() {
    setSyncBusy(true);
    setSyncMsg(null);
    try {
      const r = await callAI('/api/ai/sync', {});
      setUsage({ used: r.used, limit: r.limit });
      setSyncMsg({ ok: true, text: `The assistant now knows ${r.total} item${r.total === 1 ? '' : 's'} (${r.updated} new or changed, ${r.removed} removed).` });
    } catch (e) {
      setSyncMsg({ ok: false, text: e.message });
    }
    setSyncBusy(false);
  }

  async function buildRecipe() {
    setRecipeBusy(true);
    setRecipeErr('');
    setRecipe(null);
    setSaveMsg(null);
    try {
      const r = await callAI('/api/ai/recipe', { description: desc });
      setUsage({ used: r.used, limit: r.limit });
      setRecipe({ name: r.name || '', unmatched: r.unmatched || [], lines: r.lines.map((l) => ({ ...l, id: rid(), qty: String(l.qty) })) });
    } catch (e) {
      setRecipeErr(e.message);
    }
    setRecipeBusy(false);
  }

  const updateLine = (id, patch) => setRecipe((r) => ({ ...r, lines: r.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));

  // The AI only proposes. Everything below is plain maths on YOUR prices.
  const costLines = recipe ? recipe.lines.filter((l) => l.material_id && parseAmount(l.qty) > 0).map((l) => ({
    material_id: l.material_id, qty: parseAmount(l.qty), is_packaging: materialsById[l.material_id]?.category === 'Packaging',
  })) : [];
  const productLike = { waste_pct: 0, minutes: parseAmount(minutes), hourly_rate: Number(settings?.hourly_rate) || 0, pieces_per_batch: 1 };
  const costs = productCosts(productLike, costLines, materialsById);
  const price = suggestPrice(costs.totalCost, pricingOptions(settings, null));

  async function saveProduct() {
    setSaveMsg(null);
    if (!recipe.name.trim()) return setSaveMsg({ ok: false, text: 'Give the product a name first.' });
    if (costLines.length === 0) return setSaveMsg({ ok: false, text: 'Add at least one material.' });
    try {
      const uid = session.user.id;
      const { data: prod, error } = await supabase.from('products').insert({
        user_id: uid, name: recipe.name.trim(), notes: `Made with the AI assistant from: ${desc.slice(0, 200)}`,
        pieces_per_batch: 1, minutes: productLike.minutes, hourly_rate: productLike.hourly_rate, waste_pct: 0,
      }).select().single();
      if (error) throw error;
      const { error: e2 } = await supabase.from('recipe_lines').insert(costLines.map((l) => ({ ...l, user_id: uid, product_id: prod.id, step_key: 'ai' })));
      if (e2) throw e2;
      setSaveMsg({ ok: true, text: 'Saved as a product. Press "Update AI knowledge" so the assistant learns about it too.' });
    } catch (e) {
      setSaveMsg({ ok: false, text: 'Could not save: ' + (e.message || e) });
    }
  }

  async function ask(q) {
    const text = (q ?? question).trim();
    if (!text) return;
    setQuestion(text);
    setAskBusy(true);
    setAskErr('');
    setAnswer(null);
    try {
      const r = await callAI('/api/ai/ask', { question: text });
      setUsage({ used: r.used, limit: r.limit });
      setAnswer(r);
    } catch (e) {
      setAskErr(e.message);
    }
    setAskBusy(false);
  }

  if (!ready) return <p className="muted" style={{ padding: 40 }}>Loading…</p>;

  return (
    <div className="wrap">
      <AppNav active="assistant" />
      <h1 className="page-title">AI Assistant</h1>
      <p className="page-sub">
        A generative AI that works from your own materials and products. Describe a piece and it drafts the recipe, or ask a question about your business and it answers from your data.
      </p>

      <div className="card">
        <h2>How it works</h2>
        <ol className="muted" style={{ lineHeight: 1.8, paddingLeft: 18, margin: 0 }}>
          <li><strong>Remember:</strong> your materials and products are turned into numbers (embeddings) and stored in your database.</li>
          <li><strong>Retrieve:</strong> when you ask something, the app finds the few notes closest in meaning to it.</li>
          <li><strong>Generate:</strong> only those notes go to the language model, which writes the answer or drafts the recipe.</li>
          <li><strong>Check:</strong> plain code verifies what the model says and does all the pricing, so the AI never makes up a cost.</li>
        </ol>
        <p className="muted" style={{ marginTop: 12, lineHeight: 1.7 }}>
          <strong>Privacy:</strong> your question or description, and the matching notes about your materials and products, are sent to Google&apos;s Gemini. Customer names and orders are never sent. On Google&apos;s free tier, content may be used to improve Google&apos;s products, so don&apos;t type anything you want kept private.
          {usage && <> You have used {usage.used} of {usage.limit} AI requests today.</>}
        </p>
      </div>

      <div className="card">
        <h2>1. Update AI knowledge</h2>
        <p className="muted" style={{ marginBottom: 12 }}>Press this after you add or change materials or products. Only what changed is re-learned.</p>
        <button className="btn btn-primary" type="button" onClick={sync} disabled={syncBusy}>{syncBusy ? 'Learning…' : 'Update AI knowledge'}</button>
        {syncMsg && <p className={syncMsg.ok ? 'msg-ok' : 'msg-err'} style={{ marginTop: 10, lineHeight: 1.6 }}>{syncMsg.text}</p>}
      </div>

      <div className="card">
        <h2>2. Describe a piece, get the recipe</h2>
        <textarea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder={EXAMPLE_PIECE} style={{ width: '100%', fontFamily: 'inherit' }} />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
          <button className="btn btn-primary" type="button" onClick={buildRecipe} disabled={recipeBusy || desc.trim().length < 5}>{recipeBusy ? 'Thinking…' : 'Build the recipe'}</button>
          <button className="btn btn-ghost" type="button" onClick={() => setDesc(EXAMPLE_PIECE)}>Use an example</button>
        </div>
        {recipeErr && <p className="msg-err" style={{ marginTop: 10, lineHeight: 1.6 }}>{recipeErr}</p>}

        {recipe && (
          <div style={{ marginTop: 18 }}>
            <p className="muted" style={{ marginBottom: 10 }}>The AI proposed this. Check each line, fix anything wrong, then save.</p>
            {recipe.lines.length === 0 && <p className="msg-err">None of your materials matched that description.</p>}
            {recipe.lines.map((l) => {
              const m = materialsById[l.material_id];
              return (
                <div className="line-row" key={l.id}>
                  <div className="line-material">
                    <label>Material{l.confidence === 'low' ? ' (the AI is not sure, please check)' : ''}</label>
                    <select value={l.material_id} onChange={(e) => updateLine(l.id, { material_id: e.target.value, confidence: 'high' })}>
                      {materials.map((x) => <option key={x.id} value={x.id}>{x.name}{x.variant ? ' — ' + x.variant : ''}</option>)}
                    </select>
                    <div className="line-unit">You wrote: &ldquo;{l.from}&rdquo;{m ? ` · ${money(m.unit_cost)} per ${m.unit}` : ''}</div>
                  </div>
                  <div>
                    <label>How many{m ? ` (${m.unit})` : ''}</label>
                    <AmountInput value={l.qty} onChange={(v) => updateLine(l.id, { qty: v })} />
                  </div>
                  <button type="button" className="line-remove" onClick={() => setRecipe((r) => ({ ...r, lines: r.lines.filter((x) => x.id !== l.id) }))}>Remove</button>
                </div>
              );
            })}
            {recipe.unmatched.length > 0 && (
              <div className="callout" style={{ margin: '10px 0' }}>
                <strong>Not found in your materials:</strong> {recipe.unmatched.join('; ')}. Log them on the <Link href="/materials">Materials page</Link> if you use them.
              </div>
            )}
            <form onSubmit={(e) => e.preventDefault()} style={{ marginTop: 12 }}>
              <div><label>Product name</label><input value={recipe.name} onChange={(e) => setRecipe({ ...recipe, name: e.target.value })} /></div>
              <div><label>Minutes to make one (optional)</label><AmountInput value={minutes} onChange={setMinutes} /></div>
            </form>
            <table className="breakdown" style={{ marginTop: 14 }}>
              <tbody>
                <tr><td>Materials</td><td>{money(costs.materialCost)}</td></tr>
                <tr><td>Packaging</td><td>{money(costs.packagingCost)}</td></tr>
                <tr><td>Your time</td><td>{money(costs.labourCost)}</td></tr>
                <tr className="total"><td>Cost to make one</td><td>{money(costs.totalCost)}</td></tr>
              </tbody>
            </table>
            <div className="price-box">
              {price.ok ? (<><div className="muted">SUGGESTED PRICE (calculated by code from your own prices)</div><div className="big">{money(price.price)}</div><div className="muted">You keep {money(price.profit)} on each one.</div></>) : <div className="muted">Add materials to see a price.</div>}
            </div>
            <div className="btn-row" style={{ alignItems: 'center', marginTop: 14 }}>
              {saveMsg && <span className={saveMsg.ok ? 'msg-ok' : 'msg-err'}>{saveMsg.text}</span>}
              <button className="btn btn-primary" type="button" onClick={saveProduct}>Save as a product</button>
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <h2>3. Ask your business</h2>
        <form onSubmit={(e) => { e.preventDefault(); ask(); }} style={{ gridTemplateColumns: '1fr auto', alignItems: 'end' }}>
          <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. What did I pay for my star charms last time?" />
          <button className="btn btn-primary" type="submit" disabled={askBusy || question.trim().length < 3}>{askBusy ? 'Thinking…' : 'Ask'}</button>
        </form>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          {EXAMPLE_QUESTIONS.map((q) => <button key={q} type="button" className="pill" onClick={() => ask(q)} disabled={askBusy}>{q}</button>)}
        </div>
        {askErr && <p className="msg-err" style={{ marginTop: 10, lineHeight: 1.6 }}>{askErr}</p>}
        {answer && (
          <div style={{ marginTop: 14 }}>
            <div className="price-box" style={{ marginTop: 0, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{answer.answer}</div>
            <p className="muted" style={{ marginTop: 10 }}>
              <strong>Answered from:</strong> {answer.sources.map((s) => `${s.title} (${Math.round(s.similarity * 100)}% match)`).join(' · ')}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
