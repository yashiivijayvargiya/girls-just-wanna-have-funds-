// Server-only helpers: talk to Gemini, check who is calling, and limit usage.
// This file must never be imported by a page, because it reads secret keys.
import { createClient } from '@supabase/supabase-js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const EMBED_MODEL = 'gemini-embedding-001';
export const EMBED_DIM = 768;
const genModel = () => process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';

export class AIError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

function apiKey() {
  const k = process.env.GEMINI_API_KEY;
  if (!k) throw new AIError('The AI is not switched on yet: the GEMINI_API_KEY secret is missing on the server.', 503);
  return k;
}

function friendly(status, msg) {
  if (status === 429) return 'The free AI quota is used up for the moment. Wait a minute and try again, or try tomorrow.';
  if ((status === 400 || status === 403) && /api key|permission|credential/i.test(msg)) return 'The AI key on the server is not valid. Check GEMINI_API_KEY in Vercel.';
  if (status === 404) return `The AI model was not found (${msg}). Set GEMINI_MODEL in Vercel to a model that your Google AI Studio account can use.`;
  return `The AI service returned an error: ${msg}`;
}

async function gemini(path, body) {
  const res = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey() },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AIError(friendly(res.status, data?.error?.message || res.statusText), res.status === 429 ? 429 : 502);
  return data;
}

// Shorter vectors are enough for a small catalogue, so keep the first 768 numbers and
// re-scale them to length 1 (the model is built to allow this).
export function normalize(vec, dim = EMBED_DIM) {
  const v = vec.slice(0, dim);
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

export async function embedTexts(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const chunk = texts.slice(i, i + 50);
    const data = await gemini(`models/${EMBED_MODEL}:batchEmbedContents`, {
      requests: chunk.map((t) => ({ model: `models/${EMBED_MODEL}`, content: { parts: [{ text: t }] } })),
    });
    const embs = data.embeddings || [];
    if (embs.length !== chunk.length) throw new AIError('The AI returned an unexpected response while reading your data.', 502);
    for (const e of embs) out.push(normalize(e.values || []));
  }
  return out;
}

export async function generateText(prompt, { json = false, temperature = 0.2 } = {}) {
  const data = await gemini(`models/${genModel()}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
  });
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text.trim()) {
    const why = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason;
    throw new AIError(`The AI gave no answer${why ? ` (${why})` : ''}. Try rewording it.`, 502);
  }
  return text;
}

// Runs queries AS the logged-in person, so your privacy rules in Supabase still apply.
export async function authenticate(req) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new AIError('Please log in again.', 401);
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data?.user) throw new AIError('Your login has expired. Please log in again.', 401);
  return { sb, user: data.user };
}

// Each person gets a daily allowance so nobody can use up the free quota.
export async function takeCredit(sb) {
  const limit = Number(process.env.AI_DAILY_LIMIT) || 30;
  const { data, error } = await sb.rpc('ai_take_credit', { max_per_day: limit });
  if (error) throw new AIError(`The AI is not fully set up. Run the 004 SQL file in Supabase. (${error.message})`, 500);
  if (!data?.ok) throw new AIError(`You have used today's ${limit} AI requests. They reset tomorrow.`, 429);
  return { used: data.used, limit };
}

export async function handle(fn) {
  try {
    return Response.json(await fn());
  } catch (err) {
    if (err instanceof AIError) return Response.json({ error: err.message }, { status: err.status });
    console.error(err);
    return Response.json({ error: 'Something went wrong on the server. Please try again.' }, { status: 500 });
  }
}
