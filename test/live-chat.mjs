// node test/live-chat.mjs --profile "<connection>" [--approve-billing] [--max-tokens 32]
// One Deferred reply through Sigma's real chat route (POST /api/chats/:id/generate, what the chat page
// calls), in a throwaway character "Deferred Test" it creates in the library. Records the timing of
// every phase from the stream the page reads, checks the stored message, and leaves the chat for a look
// in the UI. Without --approve-billing it sets everything up and stops before the generate. Never
// retries. Never prints a key.
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const opt = (n, f = null) => { const i = args.indexOf(`--${n}`); return i === -1 ? f : args[i + 1]; };
const BASE = opt('base', 'http://127.0.0.1:7788');
const WANT = opt('profile');
const MAX_TOKENS = Math.max(1, Math.min(8192, Number(opt('max-tokens', '32')) || 32));
const WAIT_MS = Math.max(1, Number(opt('wait-minutes', '30')) || 30) * 60000;
const EFFORT = opt('effort', 'minimal');
const MODEL = opt('model', 'gemini-3.5-flash-lite');
const PROMPT = opt('prompt', 'Reply with exactly one word: ok');
const sigmaDir = [process.env.SIGMA_DIR, 'D:/ProjectSigma-main'].filter(Boolean).find(p => fs.existsSync(path.join(p, 'server/lib/png-card.js')));
const { writeCardChunks } = await import(pathToFileURL(path.join(sigmaDir, 'server/lib/png-card.js')).href);
const { basePng } = await import(pathToFileURL(path.join(sigmaDir, 'tools/extension-kit/index.mjs')).href);

const api = async (p, method = 'GET', body = null, extra = {}) => fetch(`${BASE}/api${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, ...extra });
const json = async (p, method, body) => { const r = await api(p, method, body); const b = await r.json().catch(() => null); if (!r.ok) throw new Error(`${method || 'GET'} ${p} answered ${r.status}: ${JSON.stringify(b)}`); return b; };
const out = { model: MODEL, maxTokens: MAX_TOKENS, effort: EFFORT };

const profiles = await json('/llm/profiles');
const p = (Array.isArray(profiles) ? profiles : profiles.profiles).find(x => x.name === WANT || x.id === WANT);
if (!p || p.kind !== 'vertex-deferred' || p.model !== MODEL) throw new Error(`need a vertex-deferred connection on ${MODEL}: got ${JSON.stringify(p && { kind: p.kind, model: p.model })}`);
out.profileId = p.id;

// the throwaway character and chat: reused when it exists
const chars = await json('/characters?q=Deferred%20Test&limit=5').catch(() => null);
let ch = (Array.isArray(chars) ? chars : chars?.characters || chars?.items || []).find(c => c.name === 'Deferred Test');
if (!ch) {
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Deferred Test', description: 'A test character for the Vertex AI Deferred connection. It answers in one short word.', first_mes: 'Ready.', tags: ['test'] } };
    const r = await api('/characters/import?name=Deferred%20Test.png', 'POST', null, { body: writeCardChunks(basePng, card), headers: { 'Content-Type': 'image/png' } });
    ch = await r.json();
    if (!r.ok) throw new Error(`import answered ${r.status}: ${JSON.stringify(ch)}`);
}
const chat = await json(`/characters/${ch.id}/chats`, 'POST', {});
const chatId = chat.id || chat.chat?.id;
await json(`/chats/${chatId}`, 'PATCH', { profileId: p.id });
await json(`/chats/${chatId}/messages`, 'POST', { mes: PROMPT });
out.characterId = ch.id;
out.chatId = chatId;
console.log(`chat ready: character "Deferred Test", chat ${chatId}, connection ${p.name}`);

if (!args.includes('--approve-billing')) { console.log('stopped before the generate (no --approve-billing)'); console.log(JSON.stringify(out, null, 2)); process.exit(0); }

const ac = new AbortController();
const cap = setTimeout(() => ac.abort(), WAIT_MS);
const t0 = Date.now();
const marks = {};
const mark = (k) => { if (!(k in marks)) marks[k] = Date.now() - t0; };
let text = '';
let reasoning = '';
let done = null;
let error = null;
let heartbeats = 0;
try {
    const resp = await api(`/chats/${chatId}/generate`, 'POST', { mode: 'append', profileId: p.id, params: { maxTokens: MAX_TOKENS, temperature: 0, reasoning: { effort: EFFORT } } }, { signal: ac.signal });
    out.httpStatus = resp.status;
    if (!resp.ok) { error = await resp.json().catch(() => ({ status: resp.status })); }
    const reader = resp.ok ? resp.body.getReader() : null;
    const dec = new TextDecoder();
    let buf = '';
    while (reader) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += dec.decode(value, { stream: true });
        let at;
        while ((at = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, at);
            buf = buf.slice(at + 2);
            const ev = block.match(/^event: (.*)$/m)?.[1];
            let data = null;
            try { data = JSON.parse(block.match(/^data: (.*)$/m)?.[1]); } catch { /* not JSON */ }
            mark('firstEvent');
            if (ev === 'chunk') {
                if (typeof data?.reasoning === 'string') {
                    reasoning += data.reasoning;
                    if (/queued at Google/.test(data.reasoning)) mark('queuedSeen');
                    if (/Deferred tier: running/.test(data.reasoning)) mark('runningSeen');
                    if (!/^Deferred tier:/.test(data.reasoning)) mark('firstThought');
                }
                if (typeof data?.text === 'string' && data.text) { text += data.text; mark('firstText'); }
                if (!data || (!data.text && !data.reasoning)) heartbeats++;
            } else if (ev === 'done') { done = data; mark('done'); }
            else if (ev === 'error') { error = data; mark('error'); }
        }
    }
} catch (err) {
    error = { kind: err?.name === 'AbortError' ? 'wait cap reached (aborted, which cancels it)' : 'network', message: String(err?.message || err) };
} finally { clearTimeout(cap); }
const total = Date.now() - t0;

const id = reasoning.match(/interaction ([\w-]+)\)/)?.[1] || null;
const startRun = marks.runningSeen ?? marks.firstText ?? null;
out.interactionId = id;
out.timing = {
    note: 'from the chat stream; queue/running are first seen by a poll, so each is late by up to one poll interval',
    totalMs: total,
    queueMs: startRun != null ? startRun : null,
    generationMs: startRun != null && marks.done != null ? marks.done - startRun : null,
    firstTextMs: marks.firstText ?? null,
    marks,
    heartbeats,
};
out.streamedReply = text;
out.reasoning = reasoning;
out.error = error;

// what the chat page shows: the stored message
const stored = await json(`/chats/${chatId}`);
const msgs = stored.messages || stored.chat?.messages || [];
const last = msgs.at(-1);
const raw = last?.raw || last;
out.storedMessage = { role: last?.role, content: last?.content ?? raw?.mes, usage: raw?.extra?.usage ?? null, reasoning: raw?.extra?.reasoning ?? null };
out.doneEvent = done ? { finishReason: done.finishReason ?? done.message?.raw?.extra?.finishReason ?? null, hasMessage: !!done.message } : null;
out.checks = {
    noError: !error,
    replyStored: last?.role === 'assistant' && (out.storedMessage.content || '') === text && text.length > 0,
    tierDeferred: out.storedMessage.usage?.service_tier === 'deferred',
    outputWithinLimit: (out.storedMessage.usage?.output_tokens ?? Infinity) <= MAX_TOKENS,
};
console.log(JSON.stringify(out, null, 2));
