import { authenticate, takeCredit, embedTexts, handle, AIError } from '../../../../lib/serverAI';
import { buildMaterialDoc, buildProductDoc } from '../../../../lib/aiDocs';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Reads your materials and products, and (re)builds the assistant's searchable memory.
// Only things that changed since last time are sent to be embedded.
export async function POST(req) {
  return handle(async () => {
    const { sb, user } = await authenticate(req);
    const credit = await takeCredit(sb);
    const uid = user.id;

    const [settings, mats, purs, prods, lines, docs] = await Promise.all([
      sb.from('business_settings').select('*').eq('user_id', uid).maybeSingle(),
      sb.from('materials').select('*').eq('user_id', uid),
      sb.from('purchases').select('material_id, purchase_date, supplier, units, total_cost').eq('user_id', uid).order('purchase_date', { ascending: false }).limit(1000),
      sb.from('products').select('*').eq('user_id', uid),
      sb.from('recipe_lines').select('*').eq('user_id', uid),
      sb.from('ai_documents').select('id, source_type, source_id, content').eq('user_id', uid),
    ]);
    const bad = [mats, purs, prods, lines, docs].find((r) => r.error);
    if (bad) throw new AIError(`Could not read your data: ${bad.error.message}`, 500);

    const st = settings.data || {};
    const currency = st.currency || '₹';
    const byId = Object.fromEntries((mats.data || []).map((m) => [m.id, m]));
    const wanted = [
      ...(mats.data || []).map((m) => ({ source_type: 'material', source_id: m.id, content: buildMaterialDoc(m, purs.data || [], currency) })),
      ...(prods.data || []).map((p) => ({
        source_type: 'product',
        source_id: p.id,
        content: buildProductDoc(p, (lines.data || []).filter((l) => l.product_id === p.id), byId, st),
      })),
    ];

    const existing = new Map((docs.data || []).map((d) => [`${d.source_type}:${d.source_id}`, d]));
    const changed = wanted.filter((w) => existing.get(`${w.source_type}:${w.source_id}`)?.content !== w.content);
    const vectors = changed.length ? await embedTexts(changed.map((c) => c.content)) : [];

    if (changed.length) {
      const rows = changed.map((c, i) => ({ user_id: uid, ...c, embedding: vectors[i], updated_at: new Date().toISOString() }));
      const { error } = await sb.from('ai_documents').upsert(rows, { onConflict: 'user_id,source_type,source_id' });
      if (error) throw new AIError(`Could not save the AI memory: ${error.message}`, 500);
    }

    const keep = new Set(wanted.map((w) => `${w.source_type}:${w.source_id}`));
    const stale = (docs.data || []).filter((d) => !keep.has(`${d.source_type}:${d.source_id}`));
    if (stale.length) await sb.from('ai_documents').delete().in('id', stale.map((d) => d.id));

    return { total: wanted.length, updated: changed.length, removed: stale.length, ...credit };
  });
}
