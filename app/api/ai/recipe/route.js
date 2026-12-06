import { authenticate, takeCredit, embedTexts, generateText, handle, AIError } from '../../../../lib/serverAI';
import { splitDescription, buildRecipePrompt, parseJson, validateRecipe } from '../../../../lib/aiDocs';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// "5 x 6mm pink glass beads, 2 gold star charms, 20cm cord"  ->  a proposed recipe.
// Step 1 (retrieve): find the materials in YOUR library that look like each part.
// Step 2 (generate): the language model picks from those and gives quantities.
// Step 3 (check): code throws away anything the model invented.
export async function POST(req) {
  return handle(async () => {
    const { sb, user } = await authenticate(req);
    const body = await req.json().catch(() => ({}));
    const description = String(body.description || '').trim();
    if (description.length < 5) throw new AIError('Describe the piece first, for example: 5 x 6mm pink glass beads, 2 gold star charms, 20cm elastic cord.', 400);
    if (description.length > 800) throw new AIError('That description is too long. Keep it under 800 characters.', 400);
    const credit = await takeCredit(sb);

    const parts = splitDescription(description);
    const queries = parts.length ? parts : [description];
    const vectors = await embedTexts(queries);

    const found = new Map();
    for (const v of vectors) {
      const { data, error } = await sb.rpc('match_ai_documents', { query_embedding: v, match_count: 4, only_type: 'material' });
      if (error) throw new AIError(`The AI memory is not set up yet. Press "Update AI knowledge" first. (${error.message})`, 500);
      for (const d of data || []) if (!found.has(d.source_id)) found.set(d.source_id, d);
    }
    if (found.size === 0) throw new AIError('The assistant does not know any of your materials yet. Press "Update AI knowledge" first.', 409);

    const ids = [...found.keys()];
    const { data: mats, error: mErr } = await sb.from('materials').select('id, name, variant, category, unit, unit_cost').eq('user_id', user.id).in('id', ids);
    if (mErr) throw new AIError(`Could not read your materials: ${mErr.message}`, 500);
    const candidates = mats || [];

    const text = await generateText(buildRecipePrompt(description, candidates), { json: true, temperature: 0.1 });
    const recipe = validateRecipe(parseJson(text), candidates);
    if (!recipe) throw new AIError('The AI gave an answer in a shape I could not read. Please try again or reword it.', 502);

    return { ...recipe, candidates: candidates.length, ...credit };
  });
}
