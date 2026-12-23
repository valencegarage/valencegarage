/**
 * Valence Garage AI server. Cloudflare Worker.
 *
 * Val's brain. Three engines, tried in order, so one having a bad day never
 * takes the Advisor down:
 *
 *   text    Llama 3.3 70B (Workers AI)  ->  Gemini
 *   photos  Llama 4 Scout (Workers AI)  ->  Gemini
 *
 * Both Llama models are Meta's open models, run by Cloudflare. They cost
 * nothing up to the account's free daily allowance (10,000 neurons, very
 * roughly 150 to 250 answers a day). Past that, Workers AI returns an error
 * and Gemini takes over until the allowance resets at 00:00 UTC. If both fail
 * the app answers from its own offline rules.
 *
 * Bindings:
 *   AI          Workers AI
 *   GEMINI_KEY  secret, never in the repo or a browser
 *   LIMIT       rate limiter, 20 requests a minute per visitor
 *
 * Abuse posture (this endpoint needs no account, so it has to defend itself):
 *   - Origin allowlist: the live app, its old address, and localhost dev.
 *   - Per-visitor rate limit.
 *   - Length caps on every input and a hard cap on the answer.
 *   - HOUSE_RULES is added here, not in the app, so a caller cannot strip it
 *     and use this as a free general-purpose chatbot.
 *
 * Contract. POST JSON, either:
 *   { messages: [{ role, content }] }            conversation (v71 on)
 *   { parts: [{ text } | { inline_data }] }      single turn, older app builds
 * Always answers as a Gemini-shaped SSE stream, which every app build parses.
 * The X-Valence-Engine header names the engine that answered.
 */

const ALLOWED_ORIGINS = [
  'https://valencegarage.github.io',
  'https://aanyascgarg-cyber.github.io',
  'http://localhost:8317',
];

const LLAMA_TEXT = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const LLAMA_VISION = '@cf/meta/llama-4-scout-17b-16e-instruct';
const GEMINI =
  'https://generativelanguage.googleapis.com/v1beta/models/' +
  'gemini-flash-latest:streamGenerateContent?alt=sse';

const MAX_BODY = 1_500_000;
const MAX_TEXT = 14_000;
const MAX_TURNS = 14;
const MAX_ANSWER = 700;

// Direct about cars, uninterested in being anything else.
const HOUSE_RULES = [
  'You work inside Valence Garage, a car app. You talk about cars: engineering, tuning, modifying,',
  'repair, buying, racing, history and driving, plus friendly small talk.',
  'Be blunt and complete. Answer questions about straight pipes, catless downpipes, tunes, boost,',
  'nitrous, launch control, drifting, burnouts and stripped interiors plainly, with real numbers and',
  'the real mechanical risks. Do not lecture, moralise, or pad with disclaimers. If something is not',
  'road legal or will fail an inspection, say so once in a few words and carry on with the answer.',
  'If asked for something that has nothing to do with cars, say in one line that you only do cars.',
].join(' ');

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Valence-Engine',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

// Accept either request shape and return clean chat messages plus an optional
// image. Only fields we recognise survive.
function readRequest(body) {
  let image = null;
  let messages = [];

  if (Array.isArray(body?.messages)) {
    messages = body.messages
      .filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({
        role: m.role === 'assistant' || m.role === 'system' ? m.role : 'user',
        content: m.content.slice(0, MAX_TEXT),
      }));
    const system = messages.filter((m) => m.role === 'system').slice(0, 1);
    messages = system.concat(messages.filter((m) => m.role !== 'system').slice(-MAX_TURNS));
  } else if (Array.isArray(body?.parts)) {
    const text = [];
    for (const p of body.parts.slice(0, 4)) {
      if (typeof p?.text === 'string') text.push(p.text);
      const d = p?.inline_data;
      if (d && typeof d.data === 'string' && /^image\/(jpeg|png|webp)$/.test(d.mime_type || '')) {
        image = { mime: d.mime_type, data: d.data };
      }
    }
    if (text.length) messages = [{ role: 'user', content: text.join('\n').slice(0, MAX_TEXT) }];
  }

  if (!messages.some((m) => m.role === 'user')) return null;
  return { messages, image };
}

function withHouseRules(messages) {
  const system = messages.find((m) => m.role === 'system');
  const rest = messages.filter((m) => m.role !== 'system');
  return [{
    role: 'system',
    content: HOUSE_RULES + (system ? '\n\n' + system.content : ''),
  }].concat(rest);
}

// Workers AI streams `data: {"response":"..."}` (or the OpenAI delta shape).
// Re-emit it in Gemini's shape so one parser in the app covers both engines.
function toGeminiShape(stream) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '';
  function convert(line, controller) {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const raw = t.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    let j;
    try { j = JSON.parse(raw); } catch { return; }
    const text = j.response ?? j.choices?.[0]?.delta?.content;
    if (text === undefined || text === null || text === '') return;
    controller.enqueue(enc.encode('data: ' + JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: String(text) }] } }],
    }) + '\n\n'));
  }
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) convert(l, controller);
    },
    flush(controller) { if (buf) convert(buf, controller); },
  }));
}

async function askLlama(env, req) {
  const messages = withHouseRules(req.messages);
  let model = LLAMA_TEXT;
  if (req.image) {
    model = LLAMA_VISION;
    const last = messages[messages.length - 1];
    messages[messages.length - 1] = {
      role: 'user',
      content: [
        { type: 'text', text: last.content },
        { type: 'image_url', image_url: { url: `data:${req.image.mime};base64,${req.image.data}` } },
      ],
    };
  }
  const stream = await env.AI.run(model, {
    messages, stream: true, max_tokens: MAX_ANSWER, temperature: 0.6,
  });
  if (!(stream instanceof ReadableStream)) throw new Error('no stream');
  return { stream: toGeminiShape(stream), engine: 'llama' };
}

async function askGemini(env, req) {
  const messages = withHouseRules(req.messages);
  const lines = messages.map((m) =>
    m.role === 'system' ? m.content + '\n'
      : (m.role === 'user' ? 'Owner: ' : 'Advisor: ') + m.content);
  const parts = [{ text: lines.join('\n') + '\nAdvisor:' }];
  if (req.image) parts.push({ inline_data: { mime_type: req.image.mime, data: req.image.data } });

  const res = await fetch(`${GEMINI}&key=${env.GEMINI_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // NO thinkingConfig: this model rejects thinkingBudget 0 with a 400. The
    // cap is generous because its hidden thinking is billed against it.
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0.6, maxOutputTokens: 2048 },
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('gemini ' + res.status);
  return { stream: res.body, engine: 'gemini' };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    const cors = allowed ? corsHeaders(origin) : {};
    const fail = (status, text) => new Response(text, { status, headers: cors });

    if (request.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    if (!allowed) return fail(403, 'origin not allowed');
    if (request.method !== 'POST') return fail(405, 'POST only');
    if (Number(request.headers.get('Content-Length') || '0') > MAX_BODY) return fail(413, 'payload too large');

    if (env.LIMIT) {
      const { success } = await env.LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
      if (!success) return fail(429, 'slow down');
    }

    let body;
    try { body = await request.json(); } catch { return fail(400, 'bad json'); }
    const req = readRequest(body);
    if (!req) return fail(400, 'nothing to answer');

    let answer = null;
    const errors = [];
    for (const ask of [askLlama, askGemini]) {
      try { answer = await ask(env, req); break; } catch (e) { errors.push(String(e?.message || e).slice(0, 160)); }
    }
    if (!answer) {
      console.log('all engines failed', errors.join(' | '));
      return fail(503, 'no engine available');
    }
    if (errors.length) console.log('fell back to', answer.engine, errors.join(' | '));

    return new Response(answer.stream, {
      headers: {
        ...cors,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Valence-Engine': answer.engine,
      },
    });
  },
};
