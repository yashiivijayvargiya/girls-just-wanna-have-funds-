import { authenticate, takeCredit, embedTexts, generateText, handle, AIError } from '../../../../lib/serverAI';
import { buildAskPrompt } from '../../../../lib/aiDocs';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Question -> find the most relevant notes about YOUR materials/products -> answer from them only.
export async function POST(req) {
  return handle(async () => {
    const { sb } = await authenticate(req);
    const body = await req.json().catch(() => ({}));
    const question = String(body.question || '').trim();
    if (question.length < 3) throw new AIError('Type a question first.', 400);
    if (question.length > 500) throw new AIError('Please keep the question under 500 characters.', 400);
    const credit = await takeCredit(sb);

    const [v] = await embedTexts([question]);
    const { data: docs, error } = await sb.rpc('match_ai_documents', { query_embedding: v, match_count: 6 });
    if (error) throw new AIError(`The AI memory is not set up yet. Press "Update AI knowledge" first. (${error.message})`, 500);
    if (!docs || docs.length === 0) throw new AIError('The assistant has nothing to look at yet. Press "Update AI knowledge" first.', 409);

    const { data: s } = await sb.from('business_settings').select('currency').maybeSingle();
    const answer = await generateText(buildAskPrompt(question, docs, s?.currency || '₹'), { temperature: 0.2 });

    return {
      answer: answer.trim(),
      sources: docs.map((d) => ({ type: d.source_type, title: d.content.split('.')[0].replace(/^(Material|Product): /, ''), similarity: Math.round(d.similarity * 100) / 100 })),
      ...credit,
    };
  });
}
