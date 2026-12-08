// node --test test/e2e.test.mjs
// A throwaway Sigma (tools/extension-kit startSigma) with this extension and a fake Google over HTTP:
// the deferred kind through Sigma's own generation service (server/llm/service.js), its chat route,
// its Test button and its stop. Also the lint the kit runs on the extension's scripts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeGoogle } from './fake-google.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '..');
const sigmaDir = [process.env.SIGMA_DIR, 'D:/ProjectSigma-main'].filter(Boolean).find(p => fs.existsSync(path.join(p, 'tools/extension-kit/index.mjs')));
const { startSigma, lintExtension } = await import(pathToFileURL(path.join(sigmaDir, 'tools/extension-kit/index.mjs')).href);

const fake = await startFakeGoogle();
const sigma = await startSigma({ extensions: [extDir], prefix: 'google-ai-e2e' });
const s = sigma.session;
after(() => { fake.close(); sigma.close(); });

const ROOT = '/v1/projects/proj/locations/global';
const sse = (text) => text.split('\n\n').filter(Boolean).map((block) => {
    const event = block.match(/^event: (.*)$/m)?.[1];
    const data = block.match(/^data: (.*)$/m)?.[1];
    let json = null;
    try { json = JSON.parse(data); } catch { /* not JSON */ }
    return { event, data: json };
});

let profileId;
let chatId;

test('the kit lint finds nothing', () => {
    assert.deepEqual(lintExtension(extDir), []);
});

test('switched on, the account gets the three kinds, and a Deferred connection saves', async () => {
    assert.equal((await s.enable('google-ai')).status, 200);
    const kinds = await s.api('/llm/kinds');
    const ours = JSON.stringify(kinds.body);
    for (const k of ['gemini', 'vertex', 'vertex-deferred']) assert.ok(ours.includes(`"${k}"`), `${k} in ${ours.slice(0, 300)}`);
    const made = await s.api('/llm/profiles', 'POST', { name: 'Deferred Argon', kind: 'vertex-deferred', baseUrl: `${fake.base}${ROOT}`, apiKey: 'ya29.tok', model: 'gemini-4-argon' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    profileId = made.body.id;
    assert.equal((await s.api('/settings', 'PATCH', { 'ext:google-ai:deferredPollSeconds': 1, 'ext:google-ai:deferredPollMaxSeconds': 1 })).status, 200);
});

test('Test passes without queueing anything', async () => {
    const creates = fake.creates().length;
    const r = await s.api('/llm/test', 'POST', { profileId });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(fake.creates().length, creates);
    const models = await s.api(`/llm/models?profileId=${encodeURIComponent(profileId)}`);
    assert.ok(models.body.some(m => m.id === 'gemini-4-argon'), JSON.stringify(models.body).slice(0, 200));
});

test('a chat reply through the Deferred tier: streamed, stored with its thinking and per-figure usage', async () => {
    const ch = await s.importCard({ name: 'Ann', description: 'A smuggler.', first_mes: 'Ann eyes you from the bar.' });
    const chat = await s.api(`/characters/${ch.id}/chats`, 'POST', {});
    chatId = chat.body.id || chat.body.chat?.id;
    assert.equal((await s.api(`/chats/${chatId}`, 'PATCH', { profileId })).status < 500, true);
    assert.equal((await s.api(`/chats/${chatId}/messages`, 'POST', { mes: 'Where is the map?' })).status, 200);
    fake.plan.next = {
        polls: ['queued', 'in_progress', 'completed'],
        stream: { events: [
            { event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: { type: 'text', text: 'Weighing the scene.' } }, event_id: 'e1' },
            { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Ann slams the mug down.' }, event_id: 'e2' },
            { event_type: 'interaction.completed', interaction: { status: 'completed' }, event_id: 'e3' },
        ] },
    };
    const gen = await s.apiRequest(`/chats/${chatId}/generate`, 'POST', { mode: 'append', profileId });
    const text = await gen.text();
    assert.equal(gen.status, 200, text.slice(0, 400));
    const events = sse(text);
    assert.ok(events.some(e => e.event === 'done'), text.slice(-400));
    assert.equal(events.filter(e => e.event === 'chunk' && typeof e.data?.text === 'string').map(e => e.data.text).join(''), 'Ann slams the mug down.');
    const sent = fake.creates().at(-1).body;
    assert.equal(sent.service_tier, 'deferred');
    assert.ok(sent.input.some(st => st.type === 'user_input' && JSON.stringify(st).includes('Where is the map?')));

    const stored = await s.api(`/chats/${chatId}`);
    const msgs = stored.body.messages || stored.body.chat?.messages;
    const reply = msgs.at(-1).raw;
    assert.equal(reply.mes, 'Ann slams the mug down.');
    assert.match(reply.extra.reasoning, /Deferred tier: queued at Google/);
    assert.match(reply.extra.reasoning, /Weighing the scene\./);
    assert.deepEqual(reply.extra.usage, {
        prompt_tokens: 120, completion_tokens: 36, total_tokens: 156,
        input_tokens: 120, output_tokens: 6, cached_input_tokens: 100, thinking_tokens: 30, service_tier: 'deferred',
    });
});

test('Stop during the queue cancels the turn at Google', async () => {
    fake.plan.next = { polls: ['queued'] };
    const cancels = fake.cancels().length;
    const ac = new AbortController();
    const resp = await s.apiRequest(`/chats/${chatId}/generate`, 'POST', { mode: 'swipe', profileId }, { signal: ac.signal });
    const reader = resp.body.getReader();
    // the first chunk is the empty heartbeat, then the queued note
    let seen = '';
    while (!seen.includes('queued at Google')) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += new TextDecoder().decode(value);
    }
    ac.abort();
    for (let i = 0; i < 100 && fake.cancels().length === cancels; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(fake.cancels().length, cancels + 1);
    const id = fake.cancels().at(-1).path.split('/').at(-2);
    assert.equal(fake.interactions.get(id).cancelled, true);
});

test('a kept request is listed in the extension\'s own data folder (ctx.files.shared), with no prompt or key, and leaves it once delivered', async () => {
    const file = path.join(process.env.CL_EXTENSIONS_DIR, '.data', 'google-ai', 'deferred-inflight.json');
    assert.equal((await s.api('/settings', 'PATCH', { 'ext:google-ai:deferredOnStop': 'keep' })).status, 200);
    try {
        fake.plan.next = { polls: ['queued', 'queued', 'queued', 'completed'] };
        const ac = new AbortController();
        const resp = await s.apiRequest('/llm/chat', 'POST', { profileId, stream: true, messages: [{ role: 'user', content: 'Kept across a restart' }] }, { signal: ac.signal });
        const reader = resp.body.getReader();
        await reader.read();
        for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 30));
        ac.abort();
        const saved = fs.readFileSync(file, 'utf8');
        assert.equal(JSON.parse(saved).length, 1);
        assert.ok(!saved.includes('Kept across') && !saved.includes('ya29'), saved);
        // the same request again picks it up and the list empties
        const creates = fake.creates().length;
        const again = await s.api('/llm/chat', 'POST', { profileId, messages: [{ role: 'user', content: 'Kept across a restart' }] });
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.equal(fake.creates().length, creates);
        assert.equal(fs.existsSync(file), false);
    } finally {
        await s.api('/settings', 'PATCH', { 'ext:google-ai:deferredOnStop': 'cancel' });
    }
});

test('a non-streaming call (/api/llm/chat, what ctx.llm.chat uses) waits for the turn and returns its usage', async () => {
    fake.plan.next = { polls: ['queued', 'completed'] };
    const r = await s.api('/llm/chat', 'POST', { profileId, messages: [{ role: 'user', content: 'Summarize.' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.content, 'Ann slams the mug down.');
    assert.equal(r.body.usage.service_tier, 'deferred');
    assert.equal(r.body.reasoning, 'Weighing the scene.');
});

test('a failed Deferred turn reaches the chat as an error, and nothing is stored', async () => {
    fake.plan.next = { polls: ['completed'], finalStatus: 'failed', extra: { error: { message: 'exceeded the 24-hour completion window' } } };
    const before = (await s.api(`/chats/${chatId}`)).body;
    const count = (before.messages || before.chat?.messages).length;
    const gen = await s.apiRequest(`/chats/${chatId}/generate`, 'POST', { mode: 'append', profileId });
    const text = await gen.text();
    const err = sse(text).find(e => e.event === 'error');
    assert.ok(err, text.slice(-300));
    assert.match(err.data.message, /24-hour completion window/);
    const afterChat = (await s.api(`/chats/${chatId}`)).body;
    assert.equal((afterChat.messages || afterChat.chat?.messages).length, count);
});
