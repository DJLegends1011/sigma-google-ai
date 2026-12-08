// node --test test/google-ai.test.mjs
// The three connection kinds against a fake Google over real HTTP, with Sigma's own LLM kit
// (server/llm/errors.js, sse.js, params.js from SIGMA_DIR). No request reaches Google.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeGoogle, FINAL } from './fake-google.mjs';
import { register } from '../server/index.js';
import {
    createDeferredRunner, deferredBody, deferredParams, deferredUsage, readOutput, thinkingLevel, toInteraction,
    DEFERRED_KIND, DEFERRED_MODELS,
} from '../server/deferred.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sigmaDir = [process.env.SIGMA_DIR, 'D:/ProjectSigma-main'].filter(Boolean).find(p => fs.existsSync(path.join(p, 'server/llm/errors.js')));
const imp = (rel) => import(pathToFileURL(path.join(sigmaDir, rel)).href);
const { LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody } = await imp('server/llm/errors.js');
const { parseSse } = await imp('server/llm/sse.js');
const { translateParams } = await imp('server/llm/params.js');
const KIT = Object.freeze({ LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody, parseSse, translateParams });

const fake = await startFakeGoogle();
after(() => fake.close());
beforeEach(() => { fake.plan.next = null; });

const ROOT = '/v1/projects/proj/locations/global';
const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };
const textOf = (evs) => evs.filter(e => typeof e.text === 'string').map(e => e.text).join('');
const reasoningOf = (evs) => evs.filter(e => typeof e.reasoning === 'string').map(e => e.reasoning).join('');
const doneOf = (evs) => evs.find(e => e.done)?.done;
const deferredPaths = () => fake.log.filter(e => e.path.includes('/interactions'));

// ---- the runner on its own, with instant clocks ----

function runnerFor(opts = {}, extra = {}) {
    const sleeps = [];
    const runner = createDeferredRunner({
        kit: KIT,
        endpoint: async (_profile, p) => ({ url: `${fake.base}${ROOT}${p}`, headers: { 'content-type': 'application/json', authorization: 'Bearer t' } }),
        options: () => ({ firstMs: 5000, maxMs: 30000, onStop: 'cancel', notes: true, stream: true, ...opts }),
        sleep: async (ms, signal) => {
            sleeps.push(ms);
            if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
            await new Promise(r => setTimeout(r, 1));
            if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
        },
        heartbeatMs: 25,
        ...extra,
    });
    return { runner, sleeps };
}
let uniq = 0;
const prepared = (text = `Hi ${++uniq}`) => ({
    body: deferredBody({ model: 'gemini-4-argon', shaped: { contents: [{ role: 'user', parts: [{ text }] }] }, generationConfig: {}, safety: 'off' }),
    clean: (t) => t,
});
const profile = { id: 'p1', kind: DEFERRED_KIND };

test('request body: always deferred + background + store; params, thinking, safety, system and pictures mapped', () => {
    const shaped = {
        systemInstruction: { parts: [{ text: 'You are Ann.' }] },
        contents: [
            { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }, { text: 'Look.' }] },
            { role: 'model', parts: [{ text: 'I see.' }] },
            { role: 'user', parts: [{ text: 'Go on.' }] },
        ],
    };
    const params = { temperature: 0.7, topP: 0.9, topK: 40, maxTokens: 900, stop: ['END'], presencePenalty: 0.5, frequencyPenalty: 0.2, seed: 7, reasoning: { effort: 'high' }, json: true };
    const gc = translateParams(params, deferredParams('gemini-4-argon', null), {});
    const body = deferredBody({ model: 'gemini-4-argon', shaped, generationConfig: gc, safety: 'off' });
    assert.equal(body.service_tier, 'deferred');
    assert.equal(body.background, true);
    assert.equal(body.store, true);
    assert.equal(body.stream, undefined, 'create never streams (deferred-tier page)');
    assert.equal(body.system_instruction, 'You are Ann.');
    assert.deepEqual(body.input, [
        { type: 'user_input', content: [{ type: 'image', data: 'AAAA', mime_type: 'image/png' }, { type: 'text', text: 'Look.' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'I see.' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'Go on.' }] },
    ]);
    assert.deepEqual(body.generation_config, { temperature: 0.7, top_p: 0.9, max_output_tokens: 900, stop_sequences: ['END'], seed: 7, thinking_level: 'high', thinking_summaries: 'auto' });
    assert.deepEqual(body.safety_settings.map(s => s.threshold), ['off', 'off', 'off', 'off']);
    assert.equal(deferredBody({ model: 'm', shaped, generationConfig: {}, safety: 'default' }).safety_settings, undefined);
    assert.equal(deferredBody({ model: 'm', shaped, generationConfig: {}, safety: 'none' }).safety_settings[0].threshold, 'block_none');
});

test('thinking levels: Sigma efforts become the four documented levels', () => {
    assert.equal(thinkingLevel('gemini-4-argon', 'none'), 'minimal');
    assert.equal(thinkingLevel('gemini-4-argon', 'minimal'), 'minimal');
    assert.equal(thinkingLevel('gemini-4-argon', 'low'), 'low');
    assert.equal(thinkingLevel('gemini-4-argon', 'xhigh'), 'high');
    assert.equal(thinkingLevel('gemini-4-argon', 'max'), 'high');
    assert.equal(thinkingLevel('gemini-4-argon', 'weird'), 'medium');
    assert.equal(thinkingLevel('m', 'medium', (_m, l) => `${l}!`), 'medium!');
    const gc = translateParams({ reasoning: { effort: 'none' } }, deferredParams('m', null), {});
    assert.equal(gc.thinking_summaries, 'none');
});

test('usage: old keys kept, each figure on its own, tier named', () => {
    const u = deferredUsage(FINAL.usage, 'deferred');
    assert.deepEqual(u, {
        prompt_tokens: 120, completion_tokens: 36, total_tokens: 156,
        input_tokens: 120, output_tokens: 6, cached_input_tokens: 100, thinking_tokens: 30, service_tier: 'deferred',
    });
    assert.equal(deferredUsage(null, 'deferred'), null);
    assert.equal(deferredUsage({ total_input_tokens: 5, total_output_tokens: 2 }).total_tokens, 7);
    assert.equal(deferredUsage({ total_input_tokens: 533, total_output_tokens: 27, total_thought_tokens: 230, total_tool_use_tokens: 9 }).total_tokens, 790);
});

test('readOutput: steps, the older outputs shape, and output_text', () => {
    assert.deepEqual(readOutput(FINAL), { text: 'Ann slams the mug down.', reasoning: 'Weighing the scene.' });
    assert.deepEqual(readOutput({ outputs: [{ type: 'text', text: 'old' }] }), { text: 'old', reasoning: '' });
    assert.deepEqual(readOutput({ output_text: 'sdk' }), { text: 'sdk', reasoning: '' });
    assert.deepEqual(toInteraction({ contents: [] }), { input: [] });
});

test('non-streaming: queued -> in_progress -> completed, polls back off and cap, usage and thinking returned', async () => {
    fake.plan.next = { polls: ['queued', 'queued', 'in_progress', 'in_progress', 'in_progress', 'completed'] };
    const { runner, sleeps } = runnerFor({ firstMs: 5000, maxMs: 12000 });
    const out = await runner.chat(profile, prepared(), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    assert.equal(out.reasoning, 'Weighing the scene.', 'no queue notes on the non-stream path');
    assert.equal(out.finishReason, 'stop');
    assert.equal(out.usage.service_tier, 'deferred');
    assert.equal(out.usage.cached_input_tokens, 100);
    assert.deepEqual(sleeps, [5000, 10000, 12000, 12000, 12000]);
    assert.equal(fake.creates().at(-1).body.service_tier, 'deferred');
    assert.equal(runner.jobs.size, 0, 'a delivered turn leaves the registry');
});

test('streaming: notes, then live thought and text deltas, nothing sent twice, usage from the final poll', async () => {
    fake.plan.next = {
        polls: ['queued', 'in_progress', 'completed'],
        stream: {
            events: [
                { event_type: 'interaction.status_update', status: 'in_progress', event_id: 'e1' },
                { event_type: 'step.start', index: 0, step: { type: 'thought' }, event_id: 'e2' },
                { event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: { type: 'text', text: 'Weighing the scene.' } }, event_id: 'e3' },
                { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Ann slams ' }, event_id: 'e4' },
                { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'the mug down.' }, event_id: 'e5' },
                { event_type: 'interaction.completed', interaction: { id: 'x', status: 'completed' }, event_id: 'e6' },
            ],
        },
    };
    const { runner } = runnerFor();
    const evs = await collect(runner.run(profile, prepared(), new AbortController().signal, { live: true }));
    assert.deepEqual(evs[0], {}, 'an event at once keeps Sigma waiting through the queue');
    assert.equal(textOf(evs), 'Ann slams the mug down.');
    assert.match(reasoningOf(evs), /^Deferred tier: queued at Google \(interaction v1_fake_\d+\)/);
    assert.match(reasoningOf(evs), /Deferred tier: running \(interaction v1_fake_\d+\)\.\n\nWeighing the scene\.$/);
    assert.equal(evs.filter(e => e.text).length, 2, 'the final poll adds nothing already streamed');
    const done = doneOf(evs);
    assert.equal(done.finishReason, 'stop');
    assert.equal(done.usage.thinking_tokens, 30);
});

test('streaming refused (400): falls back to polling and delivers the text once', async () => {
    fake.plan.next = { polls: ['in_progress', 'in_progress', 'completed'], stream: { status: 400 } };
    const { runner } = runnerFor({ notes: false });
    const evs = await collect(runner.run(profile, prepared(), new AbortController().signal));
    assert.equal(textOf(evs), 'Ann slams the mug down.');
    assert.equal(fake.log.filter(e => e.query.stream === 'true').length >= 1, true);
});

test('a dropped stream resumes from last_event_id without repeating text', async () => {
    fake.plan.next = {
        polls: ['in_progress', 'in_progress', 'in_progress', 'completed'],
        stream: {
            dropAfter: 1,
            events: [
                { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Ann slams ' }, event_id: 'a1' },
                { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'the mug down.' }, event_id: 'a2' },
                { event_type: 'interaction.completed', interaction: { status: 'completed' }, event_id: 'a3' },
            ],
        },
    };
    const mark = fake.log.length;
    const { runner } = runnerFor({ notes: false });
    const evs = await collect(runner.run(profile, prepared(), new AbortController().signal));
    assert.equal(textOf(evs), 'Ann slams the mug down.');
    const resumed = fake.log.slice(mark).filter(e => e.query.last_event_id);
    assert.equal(resumed[0]?.query.last_event_id, 'a1');
});

test('a quiet running stream still sends empty events (Sigma drops a stream silent for 120 s)', async () => {
    fake.plan.next = {
        polls: ['in_progress', 'completed'],
        stream: { events: [{ event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Ann slams the mug down.' }, event_id: 'q1', waitMs: 120 }] },
    };
    const { runner } = runnerFor({ notes: false });
    const evs = await collect(runner.run(profile, prepared(), new AbortController().signal));
    const firstText = evs.findIndex(e => e.text);
    assert.ok(evs.slice(1, firstText).filter(e => Object.keys(e).length === 0).length >= 2, 'heartbeats while Google was quiet');
    assert.equal(textOf(evs), 'Ann slams the mug down.');
});

test('a stream that stays open but silent is dropped and the poll finishes the turn', async () => {
    fake.plan.next = { polls: ['in_progress', 'in_progress', 'completed'], stream: { hang: true, events: [] } };
    const { runner } = runnerFor({ notes: false }, { silentMs: 75 });
    const evs = await collect(runner.run(profile, prepared(), new AbortController().signal));
    assert.equal(textOf(evs), 'Ann slams the mug down.');
    assert.equal(doneOf(evs).finishReason, 'stop');
});

test('Stop while queued cancels at Google (free while queued) and frees the request', async () => {
    fake.plan.next = { polls: ['queued'] };
    const { runner } = runnerFor();
    const ac = new AbortController();
    const seen = [];
    await assert.rejects((async () => {
        for await (const ev of runner.run(profile, prepared(), ac.signal)) {
            seen.push(ev);
            if (ev.reasoning) ac.abort();
        }
    })(), { name: 'AbortError' });
    assert.equal(fake.cancels().length > 0, true);
    const id = fake.cancels().at(-1).path.split('/').at(-2);
    assert.equal(fake.interactions.get(id).cancelled, true);
    assert.equal(runner.jobs.size, 0);
});

test('Stop while running (streaming) cancels at Google too', async () => {
    fake.plan.next = {
        polls: ['in_progress'],
        stream: { hang: true, events: [{ event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Ann ' }, event_id: 'r1' }] },
    };
    const before = fake.cancels().length;
    const { runner } = runnerFor({ notes: false });
    const ac = new AbortController();
    await assert.rejects((async () => {
        for await (const ev of runner.run(profile, prepared(), ac.signal)) if (ev.text) ac.abort();
    })(), { name: 'AbortError' });
    assert.equal(fake.cancels().length, before + 1);
});

test('Stop pressed while the create is still on its way: the create finishes and the new turn is cancelled', async () => {
    fake.plan.next = { polls: ['queued'], createDelayMs: 60 };
    const cancels = fake.cancels().length;
    const { runner } = runnerFor();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(collect(runner.run(profile, prepared(), ac.signal)), { name: 'AbortError' });
    assert.equal(fake.cancels().length, cancels + 1);
    assert.equal(runner.jobs.size, 0);
});

test('"keep" on Stop: no cancel, and the same request again joins the running turn instead of queueing another', async () => {
    fake.plan.next = { polls: ['queued', 'queued', 'completed'] };
    const { runner } = runnerFor({ onStop: 'keep', notes: false, stream: false });
    const req = prepared('the same words');
    const creates = fake.creates().length;
    const cancels = fake.cancels().length;
    const ac = new AbortController();
    await assert.rejects((async () => { for await (const ev of runner.run(profile, req, ac.signal)) { if (!ev.done) ac.abort(); } })(), { name: 'AbortError' });
    assert.equal(fake.cancels().length, cancels, 'kept running');
    assert.equal(runner.jobs.size, 1);
    const out = await runner.chat(profile, req, new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    assert.equal(fake.creates().length, creates + 1, 'one create for both requests');
    assert.equal(runner.jobs.size, 0);
});

test('two identical requests at once share one Deferred turn', async () => {
    fake.plan.next = { polls: ['queued', 'queued', 'completed'] };
    const { runner } = runnerFor({ notes: false, stream: false });
    const req = prepared('twice');
    const creates = fake.creates().length;
    const [a, b] = await Promise.all([runner.chat(profile, req, new AbortController().signal), runner.chat(profile, req, new AbortController().signal)]);
    assert.equal(a.content, 'Ann slams the mug down.');
    assert.equal(b.content, 'Ann slams the mug down.');
    assert.equal(fake.creates().length, creates + 1);
});

test('one request stopping does not cancel a turn another identical request is still waiting on', async () => {
    fake.plan.next = { polls: ['queued', 'queued', 'queued', 'completed'] };
    const { runner } = runnerFor({ notes: false, stream: false });
    const req = prepared('shared');
    const cancels = fake.cancels().length;
    const ac = new AbortController();
    const waiting = runner.chat(profile, req, new AbortController().signal);
    await new Promise(r => setTimeout(r, 5));
    await assert.rejects((async () => { for await (const ev of runner.run(profile, req, ac.signal)) { if (!ev.done) ac.abort(); } })(), { name: 'AbortError' });
    assert.equal((await waiting).content, 'Ann slams the mug down.');
    assert.equal(fake.cancels().length, cancels);
});

test('never another tier: a create answer naming another tier, or no tier that the stored record confirms, is cancelled and refused', async () => {
    const cases = [
        [{ tier: 'standard' }, /answer said service_tier "standard"/],
        [{ tier: 'flex' }, /answer said service_tier "flex"/],
        [{ tier: undefined, recordTier: undefined }, /named no tier and the stored interaction says null/],
        [{ tier: undefined, recordTier: 'standard' }, /named no tier and the stored interaction says "standard"/],
        [{ tier: undefined, getErrors: [{ status: 500, body: { error: { message: 'down' } } }] }, /could not be read back/],
        [{ tier: ['deferred'] }, /answer said service_tier \["deferred"\]/],
        [{ tier: 'Deferred' }, /answer said service_tier "Deferred"/],
        [{ tier: 'service_tier_deferred_x' }, /service_tier_deferred_x/],
        [{ tier: undefined, recordId: 'v1_some_other' }, /named no tier and the stored interaction says "deferred"/],
    ];
    for (const [step, re] of cases) {
        fake.plan.next = step;
        const cancels = fake.cancels().length;
        const creates = fake.creates().length;
        const { runner } = runnerFor();
        await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), (err) => {
            assert.match(err.message, /did not confirm the Deferred tier/);
            assert.match(err.message, re);
            assert.equal(err.retryable, false);
            return true;
        });
        assert.equal(fake.cancels().length, cancels + 1, `cancelled for ${JSON.stringify(step)}`);
        assert.equal(fake.creates().length, creates + 1, 'never sent again');
    }
});

test('the live case: a create answer that names no tier runs once the stored interaction says "deferred" (a free GET)', async () => {
    fake.plan.next = { tier: undefined, polls: ['queued', 'completed'] };
    const cancels = fake.cancels().length;
    const lines = [];
    const { runner } = runnerFor({ notes: false }, { log: (l) => lines.push(l) });
    const out = await runner.chat(profile, prepared(), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    assert.equal(out.usage.service_tier, 'deferred');
    assert.equal(fake.cancels().length, cancels);
    assert.ok(lines.some(l => /create named no tier; the stored interaction .* says: .*"service_tier":"deferred"/.test(l)), lines.join('\n'));
    // the proto enum spelling is the same tier
    fake.plan.next = { tier: 'SERVICE_TIER_DEFERRED', polls: ['completed'] };
    assert.equal((await runner.chat(profile, prepared(), new AbortController().signal)).content, 'Ann slams the mug down.');
});

test('diagnostic log: upstream statuses and bodies, state changes, failures; never a credential or prompt text', async () => {
    const lines = [];
    const { runner } = runnerFor({ notes: false }, { log: (l) => lines.push(l) });
    fake.plan.next = { createError: { status: 403, body: { error: { code: 'permission_denied', message: 'caller lacks aiplatform.interactions.create; key=AIzaSyFAKEFAKEFAKEFAKEFAKE00 Bearer ya29.secret' } } } };
    await assert.rejects(runner.chat(profile, prepared('my secret prompt'), new AbortController().signal));
    fake.plan.next = { polls: ['queued', 'in_progress', 'completed'] };
    await runner.chat(profile, prepared('my secret prompt 2'), new AbortController().signal);
    const all = lines.join('\n');
    assert.match(all, /create answered 403: .*permission_denied/);
    assert.match(all, /create answered 200: \{"id":"v1_fake_\d+","status":"queued","service_tier":"deferred"/);
    assert.match(all, /queued -> in_progress/);
    assert.match(all, /in_progress -> completed/);
    assert.match(all, /request failed: .*caller lacks/);
    assert.ok(!/AIzaSyFAKE|ya29\.secret|secret prompt/.test(all), all);
});

test('create accepted (200) but its answer breaks off: never retryable, never sent again', async () => {
    fake.plan.next = { createBodyDrop: true };
    const creates = fake.creates().length;
    const lines = [];
    const { runner } = runnerFor({}, { log: (l) => lines.push(l) });
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), (err) => {
        assert.equal(err.retryable, false);
        assert.equal(err.kind, 'network');
        assert.match(err.message, /accepted the Deferred request but its answer broke off/);
        return true;
    });
    assert.equal(fake.creates().length, creates + 1);
    assert.equal(runner.jobs.size, 0);
    assert.ok(lines.some(l => /its body could not be read/.test(l)));
});

test('the log wrapper scrubs every line, including a key cut off before its END marker', async () => {
    const lines = [];
    const { runner } = runnerFor({}, { log: (l) => lines.push(l) });
    fake.plan.next = { createError: { status: 400, body: { error: { message: 'bad -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC' + 'A'.repeat(600) } } } };
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal));
    const all = lines.join('\n');
    assert.ok(!/MIIEvQ/.test(all), all);
    assert.match(all, /<redacted key>/);
});

test('usage names the tier only as Google\'s final record does; a record without one reads "unreported"', async () => {
    const { runner } = runnerFor({ notes: false });
    fake.plan.next = { polls: ['completed'] };
    assert.equal((await runner.chat(profile, prepared(), new AbortController().signal)).usage.service_tier, 'deferred');
    // confirmed at create (the answer named it), but the final record leaves it out
    fake.plan.next = { polls: ['completed'], recordTier: undefined };
    assert.equal((await runner.chat(profile, prepared(), new AbortController().signal)).usage.service_tier, 'unreported');
});

test('a cancel answered 409 is logged as already finished, not as cancelled', async () => {
    const lines = [];
    const { runner } = runnerFor({ notes: false }, { log: (l) => lines.push(l) });
    // named another tier, but already final by the time the cancel lands (as the live test's turn was)
    fake.plan.next = { tier: 'standard', polls: ['completed'] };
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), /did not confirm/);
    assert.ok(lines.some(l => /^cancel of v1_fake_\d+: it had already finished \(409\)/.test(l)), lines.join('\n'));
    assert.ok(!lines.some(l => /^cancelled /.test(l)));
});

test('final statuses: failed, cancelled, requires_action and unknown are errors; incomplete and requires_continuation end as length', async () => {
    const cases = [
        ['failed', { errors: [{ code: 'internal', message: 'model blew up' }] }, /failed: model blew up \(a failed turn is not billed\)/],
        ['failed', { error: { message: 'exceeded the 24-hour window' } }, /24-hour window/],
        ['requires_action', {}, /tool call/],
        ['budget_exceeded', {}, /unknown status "budget_exceeded"/],
    ];
    for (const [status, extra, re] of cases) {
        fake.plan.next = { polls: ['queued', 'completed'], finalStatus: status, extra };
        const { runner } = runnerFor({ notes: false });
        await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), re);
        assert.equal(runner.jobs.size, 0);
    }
    for (const status of ['incomplete', 'requires_continuation']) {
        fake.plan.next = { polls: ['completed'], finalStatus: status };
        const { runner } = runnerFor();
        const out = await runner.chat(profile, prepared(), new AbortController().signal);
        assert.equal(out.finishReason, 'length');
        assert.equal(out.content, 'Ann slams the mug down.');
    }
});

test('cancelled elsewhere and expired (404) interactions are errors', async () => {
    fake.plan.next = { polls: ['queued', 'queued'] };
    const { runner } = runnerFor({ notes: false, stream: false });
    const req = prepared();
    const p = runner.chat(profile, req, new AbortController().signal);
    await new Promise(r => setTimeout(r, 5));
    const id = fake.creates().at(-1) && [...fake.interactions.keys()].at(-1);
    fake.interactions.get(id).cancelled = true;
    await assert.rejects(p, /was cancelled before it finished/);

    fake.plan.next = { polls: ['queued'], getErrors: [{ status: 404, body: { error: { code: 'not_found', message: 'gone' } } }] };
    const r2 = runnerFor();
    await assert.rejects(r2.runner.chat(profile, prepared(), new AbortController().signal), /no longer exists at Google/);
    assert.equal(r2.runner.jobs.size, 0);
});

test('a poll that cannot reach Google is retried; after five it fails without cancelling, and the turn can be picked up', async () => {
    fake.plan.next = { polls: ['queued', 'completed'], getErrors: ['drop', 'drop'] };
    const { runner } = runnerFor({ notes: false });
    const out = await runner.chat(profile, prepared(), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');

    fake.plan.next = { polls: ['queued', 'completed'], getErrors: ['drop', 'drop', 'drop', 'drop', 'drop'] };
    const r2 = runnerFor({ notes: false });
    const req = prepared();
    const cancels = fake.cancels().length;
    await assert.rejects(r2.runner.chat(profile, req, new AbortController().signal), /it was not cancelled, and sending the same request again picks it up/);
    assert.equal(fake.cancels().length, cancels);
    assert.equal((await r2.runner.chat(profile, req, new AbortController().signal)).content, 'Ann slams the mug down.');
});

test('create: no failure is ever retryable (Sigma never resends a billable create); a 400 names the usual causes', async () => {
    fake.plan.next = { createHang: true };
    const creates = fake.creates().length;
    const { runner } = runnerFor();
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), (err) => {
        assert.equal(err.kind, 'network');
        assert.equal(err.retryable, false);
        assert.match(err.message, /may or may not have been queued/);
        return true;
    });
    assert.equal(fake.creates().length, creates + 1);

    fake.plan.next = { createError: { status: 429, body: { error: { code: 'too_many_requests', message: 'slow down' } }, headers: { 'retry-after': '3' } } };
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), (err) => err.retryable === false && err.kind === 'rate_limit' && /not sent again/.test(err.message));

    for (const status of [408, 503]) {
        fake.plan.next = { createError: { status, body: { error: { code: 'unavailable', message: 'try later' } } } };
        await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), (err) => {
            assert.equal(err.retryable, false, `${status} on create is not retried by Sigma (it may have queued)`);
            assert.match(err.message, /may or may not have been queued/);
            return true;
        });
    }

    fake.plan.next = { createError: { status: 400, body: { error: { code: 'invalid_request', message: 'bad endpoint' } } } };
    await assert.rejects(runner.chat(profile, prepared(), new AbortController().signal), /bad endpoint \(the Deferred tier needs the global endpoint/);
    assert.equal(runner.jobs.size, 0);
});

// ---- the extension as Sigma loads it ----

// a ctx.files.shared() stand-in kept in memory, so two boots can share it like a restart does
function memoryFolder() {
    const files = new Map();
    return {
        files,
        read: (n) => files.get(n) ?? null,
        readJson: (n, fb = null) => (files.has(n) ? JSON.parse(files.get(n)) : fb),
        write: (n, d) => { files.set(n, String(d)); },
        writeJson: (n, v) => { files.set(n, JSON.stringify(v, null, 2)); },
        remove: (n) => { files.delete(n); },
        list: () => [...files.keys()],
        path: (n) => n,
    };
}

function boot(settings = {}, { folder = null } = {}) {
    const adapters = new Map();
    const hooks = [];
    const store = { ...settings };
    const ctx = {
        llm: { kit: KIT, registerAdapter: (a) => { adapters.set(a.kind, a); return () => {}; } },
        hooks: { add: (name, fn) => { hooks.push({ name, fn }); } },
        // a library of its own settings (db.settings) wins, as a second account's would
        setting: (db, key) => (db?.settings && key in db.settings ? db.settings[key] : store[key]),
        ...(folder ? { files: { shared: () => folder } } : {}),
    };
    register({}, ctx);
    // what server/llm/service.js buildRequest does before an adapter sees a request
    const request = (kind, req, facts = {}) => hooks.filter(h => h.name === 'llm.request')
        .reduce((r, h) => h.fn(r, { db: { name: 'D:/data/default/library.db' }, profileKind: kind, profileId: 'p1', purpose: 'chat', ...facts }), req);
    return { adapters, request, store };
}
const msgs = [{ role: 'system', content: 'You are Ann.' }, { role: 'user', content: 'Hello' }];

test('three kinds register; the deferred kind declares only what the Interactions API takes', () => {
    const { adapters } = boot();
    assert.deepEqual([...adapters.keys()], ['gemini', 'vertex', 'vertex-deferred']);
    const d = adapters.get('vertex-deferred');
    assert.equal(d.displayName, 'Google Vertex AI (Deferred)');
    assert.deepEqual(Object.keys(d.paramTable).sort(), ['maxTokens', 'reasoning', 'seed', 'stop', 'temperature', 'topP']);
    assert.equal(d.capabilities.json, false);
    assert.equal(d.capabilities.streaming, true);
    assert.ok(adapters.get('vertex').paramTable.topK, 'the standard kinds keep their samplers');
});

test('deferred endpoint: project path on the global endpoint whatever the Vertex location; Api-Revision pinned', async () => {
    const { adapters, request } = boot({ vertexProject: 'proj', vertexLocation: 'us-central1' });
    const d = adapters.get('vertex-deferred');
    fake.plan.next = { polls: ['completed'] };
    const p = { id: 'p1', kind: DEFERRED_KIND, api_key: 'ya29.tok', base_url: '', model: 'gemini-4-argon' };
    // the real host, but nothing may leave the machine: capture the URL and answer from the fake
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = (url, init) => { urls.push({ url: String(url), headers: init.headers }); return realFetch(String(url).replace('https://aiplatform.googleapis.com', fake.base), init); };
    try {
        const out = await d.chat(p, request(DEFERRED_KIND, { messages: msgs, params: {} }), new AbortController().signal);
        assert.equal(out.content, 'Ann slams the mug down.');
    } finally { globalThis.fetch = realFetch; }
    assert.equal(urls[0].url, 'https://aiplatform.googleapis.com/v1/projects/proj/locations/global/interactions');
    assert.equal(urls[0].headers.authorization, 'Bearer ya29.tok');
    assert.equal(urls[0].headers['api-revision'], '2026-05-20');
    assert.ok(urls.every(u => /\/locations\/global\/interactions/.test(u.url)));
});

test('deferred with an express key: x-goog-api-key header, project path when set, the SDK express route when not', async () => {
    for (const [settings, expected] of [[{ vertexProject: 'proj' }, '/v1/projects/proj/locations/global/interactions'], [{}, '/v1beta1/interactions']]) {
        const { adapters, request } = boot(settings);
        const d = adapters.get('vertex-deferred');
        const realFetch = globalThis.fetch;
        const seen = [];
        globalThis.fetch = (url, init) => { seen.push({ url: String(url), headers: init.headers }); return realFetch(String(url).replace('https://aiplatform.googleapis.com', fake.base).replace(/\/v1beta1\//, `${ROOT}/`), init); };
        fake.plan.next = { polls: ['completed'] };
        try {
            await d.chat({ id: 'p1', api_key: 'AQ.expresskey', model: 'gemini-3.8-flash' }, request(DEFERRED_KIND, { messages: msgs, params: {} }), new AbortController().signal);
        } finally { globalThis.fetch = realFetch; }
        assert.equal(new URL(seen[0].url).pathname, expected);
        assert.equal(seen[0].headers['x-goog-api-key'], 'AQ.expresskey');
        assert.ok(!seen[0].url.includes('key='), 'the key is a header, not in the address');
    }
});

test('auth refresh: a credentials JSON gets a fresh token for later polls of a long request', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = { type: 'service_account', client_email: 'sa@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'proj', token_uri: `${fake.base}/token` };
    // the fake's tokens live 60 s, and a token is cached until a minute before it lapses: every call mints anew
    const { adapters, request } = boot({ deferredPollSeconds: 1, deferredPollMaxSeconds: 1 });
    const d = adapters.get('vertex-deferred');
    fake.plan.next = { polls: ['queued', 'completed'] };
    const p = { id: 'p1', api_key: JSON.stringify(sa), base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' };
    const mark = fake.log.length;
    const out = await d.chat(p, request(DEFERRED_KIND, { messages: msgs, params: {} }), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    const auths = fake.log.slice(mark).filter(e => e.path.includes('/interactions')).map(e => e.headers.authorization);
    assert.ok(auths.length >= 3);
    assert.equal(new Set(auths).size, auths.length, `each call carried a fresh token: ${auths.join(', ')}`);
});

test('Test (purpose test) reads the interaction list and queues nothing; Check is refused with the reason', async () => {
    const { adapters, request } = boot({ vertexProject: 'proj' });
    const d = adapters.get('vertex-deferred');
    const p = { id: 'p1', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' };
    const creates = fake.creates().length;
    const out = await d.chat(p, request(DEFERRED_KIND, { messages: [{ role: 'user', content: 'Hi' }], params: { maxTokens: 1 } }, { purpose: 'test' }), new AbortController().signal);
    assert.equal(out.content, 'ok');
    assert.equal(fake.log.at(-1).query.page_size, '1');
    const evs = await collect(d.chatStream(p, request(DEFERRED_KIND, { messages: [{ role: 'user', content: 'Hi' }], params: {} }, { purpose: 'test' }), new AbortController().signal));
    assert.equal(doneOf(evs).finishReason, 'stop');
    await assert.rejects(d.chat(p, request(DEFERRED_KIND, { messages: [{ role: 'user', content: 'x', images: [{ mediaType: 'image/png', data: 'AA' }] }], params: {} }, { purpose: 'test' }), new AbortController().signal), /set Sees pictures to Yes/);
    assert.equal(fake.creates().length, creates, 'no Deferred turn was queued by Test or Check');
    // a chat request on the same connection is not a probe
    const other = request('vertex', { messages: [], params: {} }, { purpose: 'test' });
    assert.equal(Object.keys(other).some(k => k.startsWith('_googleAi')), false, 'other kinds are untouched');
});

test('listModels: the documented Deferred list, checked by a free list read', async () => {
    const { adapters } = boot();
    const d = adapters.get('vertex-deferred');
    const models = await d.listModels({ id: 'p1', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}` }, new AbortController().signal);
    assert.deepEqual(models.map(m => m.id), DEFERRED_MODELS);
    assert.ok(models.every(m => m.vision === true && m.contextLength === undefined));
    assert.equal(fake.log.at(-1).query.page_size, '1');
});

test('deferred thinking follows the main kinds\' rule: minimal only where a model takes it (levelFor)', async () => {
    const { adapters, request } = boot({ deferredNotes: 'off' });
    const d = adapters.get('vertex-deferred');
    for (const [model, effort, level] of [['gemini-3.5-flash-lite', 'minimal', 'minimal'], ['gemini-4-argon', 'minimal', 'low'], ['gemini-4-argon', 'none', 'low'], ['gemini-3.8-flash', 'max', 'high']]) {
        fake.plan.next = { polls: ['completed'] };
        await d.chat({ id: 'p1', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}`, model }, request(DEFERRED_KIND, { messages: msgs, params: { reasoning: { effort } } }), new AbortController().signal);
        assert.equal(fake.creates().at(-1).body.generation_config.thinking_level, level, `${model} ${effort}`);
    }
});

test('deferred streaming through the adapter cleans Braille blanks like the other kinds', async () => {
    const { adapters, request } = boot({ brailleSpaces: 'all', deferredNotes: 'off' });
    const d = adapters.get('vertex-deferred');
    fake.plan.next = { polls: ['completed'], final: { ...FINAL, steps: [{ type: 'model_output', content: [{ type: 'text', text: 'a\u2800b' }] }] } };
    const evs = await collect(d.chatStream({ id: 'p1', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' }, request(DEFERRED_KIND, { messages: msgs, params: {} }), new AbortController().signal));
    assert.equal(textOf(evs), 'a b');
});

// ---- duplicate isolation: accounts, projects, credentials ----

// two requests with the same words while the first is still queued: answers how many creates they made
async function sameWordsTwice(first, second) {
    const creates = fake.creates().length;
    fake.plan.next = { polls: ['queued', 'queued', 'completed'] };
    const a = first.adapter.chat(first.profile, first.req, new AbortController().signal);
    await new Promise(r => setTimeout(r, 30));
    fake.plan.next = { polls: ['queued', 'completed'] };
    const b = second.adapter.chat(second.profile, second.req, new AbortController().signal);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.content, 'Ann slams the mug down.');
    assert.equal(rb.content, 'Ann slams the mug down.');
    return fake.creates().length - creates;
}
const words = () => [{ role: 'user', content: `Isolation ${++uniq}` }];
const fast = { deferredPollSeconds: 1, deferredPollMaxSeconds: 1, deferredNotes: 'off' };

test('isolation: the same request from two accounts (libraries) on one server queues two turns', async () => {
    const { adapters, request } = boot({ ...fast, vertexProject: 'proj' });
    const d = adapters.get('vertex-deferred');
    const profile = { id: 'same-uuid', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' };
    const m = words();
    const mk = (lib) => ({ adapter: d, profile, req: request(DEFERRED_KIND, { messages: m, params: {} }, { db: { name: lib } }) });
    assert.equal(await sameWordsTwice(mk('D:/data/alice/library.db'), mk('D:/data/bob/library.db')), 2);
    assert.equal(await sameWordsTwice(mk('D:/data/alice/library.db'), mk('D:/data/alice/library.db')), 1, 'the same account still joins');
});

test('isolation: two Google Cloud projects, or two express keys with no project, never share a turn', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => realFetch(String(url).replace('https://aiplatform.googleapis.com', fake.base).replace(/\/v1beta1\//, `${ROOT}/`).replace(/\/v1\/projects\/[^/]+\/locations\/global\//, `${ROOT}/`), init);
    try {
        // projects named in settings: a token, project A then project B
        const a = boot({ ...fast, vertexProject: 'proj-a' });
        const b = boot({ ...fast, vertexProject: 'proj-b' });
        const m = words();
        const p = { id: 'p1', api_key: 'ya29.tok', base_url: '', model: 'gemini-4-argon' };
        assert.equal(await sameWordsTwice(
            { adapter: a.adapters.get(DEFERRED_KIND), profile: p, req: a.request(DEFERRED_KIND, { messages: m, params: {} }) },
            { adapter: b.adapters.get(DEFERRED_KIND), profile: p, req: b.request(DEFERRED_KIND, { messages: m, params: {} }) },
        ), 2, 'two projects');
        // express keys with no project: one address for every key, so the key itself must separate them
        const e = boot(fast);
        const d = e.adapters.get(DEFERRED_KIND);
        const m2 = words();
        const k = (key) => ({ adapter: d, profile: { id: 'p1', api_key: key, base_url: '', model: 'gemini-3.8-flash' }, req: e.request(DEFERRED_KIND, { messages: m2, params: {} }) });
        assert.equal(await sameWordsTwice(k('AQ.key-of-project-a'), k('AQ.key-of-project-b')), 2, 'two express keys');
        assert.equal(await sameWordsTwice(k('AQ.key-of-project-a'), k('AQ.key-of-project-a')), 1, 'the same key joins');
    } finally { globalThis.fetch = realFetch; }
});

test('isolation: two service accounts differ, but a re-pasted access token for the same project still joins', async () => {
    const { adapters, request } = boot({ ...fast, vertexProject: 'proj' });
    const d = adapters.get('vertex-deferred');
    const m = words();
    const base = `${fake.base}${ROOT}`;
    const mk = (api_key) => ({ adapter: d, profile: { id: 'p1', api_key, base_url: base, model: 'gemini-4-argon' }, req: request(DEFERRED_KIND, { messages: m, params: {} }) });
    assert.equal(await sameWordsTwice(mk('ya29.first-paste'), mk('ya29.pasted-again-later')), 1);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const sa = (email) => JSON.stringify({ type: 'service_account', client_email: email, private_key: pem, project_id: 'proj', token_uri: `${fake.base}/token` });
    const m2 = words();
    const mk2 = (api_key) => ({ adapter: d, profile: { id: 'p1', api_key, base_url: base, model: 'gemini-4-argon' }, req: request(DEFERRED_KIND, { messages: m2, params: {} }) });
    assert.equal(await sameWordsTwice(mk2(sa('one@proj.iam.gserviceaccount.com')), mk2(sa('two@proj.iam.gserviceaccount.com'))), 2);
});

test('isolation: two accounts with the same connection id each use their own settings (project)', async () => {
    const { adapters, request } = boot(fast);
    const d = adapters.get('vertex-deferred');
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = (url, init) => { urls.push(String(url)); return realFetch(String(url).replace('https://aiplatform.googleapis.com', fake.base).replace(/\/v1\/projects\/[^/]+\/locations\/global\//, `${ROOT}/`), init); };
    const profile = { id: 'same-uuid', api_key: 'ya29.tok', base_url: '', model: 'gemini-4-argon' };
    const alice = { name: 'D:/data/alice/library.db', settings: { vertexProject: 'alice-proj' } };
    const bob = { name: 'D:/data/bob/library.db', settings: { vertexProject: 'bob-proj' } };
    try {
        // both requests pass the filter before either reaches Google, as two accounts' concurrent calls do
        const ra = request(DEFERRED_KIND, { messages: words(), params: {} }, { db: alice, profileId: 'same-uuid' });
        const rb = request(DEFERRED_KIND, { messages: words(), params: {} }, { db: bob, profileId: 'same-uuid' });
        fake.plan.next = { polls: ['completed'] };
        await d.chat(profile, ra, new AbortController().signal);
        fake.plan.next = { polls: ['completed'] };
        await d.chat(profile, rb, new AbortController().signal);
    } finally { globalThis.fetch = realFetch; }
    const creates = urls.filter(u => /\/interactions$/.test(u));
    assert.deepEqual(creates.map(u => u.match(/projects\/([^/]+)/)[1]), ['alice-proj', 'bob-proj']);
});

// ---- restart recovery ----

test('restart: a kept turn is saved without prompt or key, and the same request after a restart picks it up', async () => {
    const folder = memoryFolder();
    const settings = { ...fast, vertexProject: 'proj', deferredOnStop: 'keep' };
    const profile = { id: 'p1', api_key: 'ya29.secret-token', base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' };
    const m = [{ role: 'user', content: 'A very private prompt' }];
    const first = boot(settings, { folder });
    fake.plan.next = { polls: ['queued', 'queued', 'completed'] };
    const ac = new AbortController();
    const evs = first.adapters.get(DEFERRED_KIND).chatStream(profile, first.request(DEFERRED_KIND, { messages: m, params: {} }), ac.signal);
    await assert.rejects((async () => { for await (const ev of evs) if (!ev.done) ac.abort(); })(), { name: 'AbortError' });
    const saved = folder.read('deferred-inflight.json');
    assert.ok(saved, 'the in-flight list was written');
    assert.equal(JSON.parse(saved).length, 1);
    assert.ok(!saved.includes('private prompt') && !saved.includes('secret-token'), saved);

    // the restart: a fresh module state reading the same folder
    const creates = fake.creates().length;
    const second = boot(settings, { folder });
    const out = await second.adapters.get(DEFERRED_KIND).chat(profile, second.request(DEFERRED_KIND, { messages: m, params: {} }), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    assert.equal(fake.creates().length, creates, 'no second turn was queued');
    assert.equal(folder.read('deferred-inflight.json'), null, 'a delivered turn leaves the list');
});

test('restart: under "cancel", a turn left from before the restart is cancelled the next time its connection is used; other connections\' are not', async () => {
    const folder = memoryFolder();
    const settings = { ...fast, vertexProject: 'proj' };
    const profile = { id: 'p1', api_key: 'ya29.tok', base_url: `${fake.base}${ROOT}`, model: 'gemini-4-argon' };
    const other = { ...profile, id: 'p2' };
    // two turns in flight when Sigma stops (the restart drops the page without a Stop)
    const first = boot(settings, { folder });
    const d1 = first.adapters.get(DEFERRED_KIND);
    fake.plan.next = { polls: ['queued'] };
    d1.chat(profile, first.request(DEFERRED_KIND, { messages: words(), params: {} }), new AbortController().signal).catch(() => {});
    await new Promise(r => setTimeout(r, 30));
    fake.plan.next = { polls: ['queued'] };
    d1.chat(other, first.request(DEFERRED_KIND, { messages: words(), params: {} }, { profileId: 'p2' }), new AbortController().signal).catch(() => {});
    await new Promise(r => setTimeout(r, 30));
    const list = JSON.parse(folder.read('deferred-inflight.json'));
    assert.equal(list.length, 2);

    const second = boot(settings, { folder });
    const cancels = fake.cancels().length;
    fake.plan.next = { polls: ['completed'] };
    const out = await second.adapters.get(DEFERRED_KIND).chat(profile, second.request(DEFERRED_KIND, { messages: words(), params: {} }), new AbortController().signal);
    assert.equal(out.content, 'Ann slams the mug down.');
    const cancelled = fake.cancels().slice(cancels).map(c => c.path.split('/').at(-2));
    assert.deepEqual(cancelled, [list.find(e => e.profileId === 'p1').id], 'only p1\'s leftover');
    assert.deepEqual(JSON.parse(folder.read('deferred-inflight.json')).map(e => e.profileId), ['p2']);
});

test('restart: an unreadable in-flight file is logged and ignored, not fatal', () => {
    const folder = memoryFolder();
    folder.readJson = () => { throw new Error('deferred-inflight.json is not JSON'); };
    const { adapters } = boot({}, { folder });
    assert.ok(adapters.get(DEFERRED_KIND));
});

// ---- the two generateContent kinds are unchanged ----

test('AI Studio and standard Vertex still speak generateContent, with usage widened but the old keys intact', async () => {
    const { adapters, request } = boot();
    const mark = fake.log.length;
    const studio = await adapters.get('gemini').chat({ id: 's', api_key: 'AIzaKey', base_url: `${fake.base}/v1beta`, model: 'gemini-3.8-flash' }, request('gemini', { messages: msgs, params: { reasoning: { effort: 'low' }, topK: 5 } }), new AbortController().signal);
    assert.equal(studio.content, 'Hello there.');
    assert.equal(studio.reasoning, 'thinking');
    assert.deepEqual(studio.usage, {
        prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
        input_tokens: 10, output_tokens: 3, cached_input_tokens: 4, thinking_tokens: 2,
        traffic_type: 'ON_DEMAND', service_tier: 'standard',
    });
    const sent = fake.log[mark];
    assert.match(sent.path, /\/v1beta\/models\/gemini-3\.8-flash:generateContent$/);
    assert.equal(sent.headers['x-goog-api-key'], 'AIzaKey');
    assert.equal(sent.body.generationConfig.topK, 5);
    assert.equal(sent.body.generationConfig.thinkingConfig.thinkingLevel, 'low');
    assert.equal(sent.body.service_tier, undefined);

    const evs = await collect(adapters.get('vertex').chatStream({ id: 'v', api_key: 'AQ.key', base_url: `${fake.base}/v1/publishers/google`, model: 'gemini-2.5-flash' }, request('vertex', { messages: msgs, params: {} }), new AbortController().signal));
    assert.equal(textOf(evs), 'Hello.');
    assert.equal(doneOf(evs).usage.prompt_tokens, 10);
    assert.match(fake.log.at(-1).path, /:streamGenerateContent$/);
    assert.equal(fake.log.at(-1).query.key, 'AQ.key');
});

test('no standard-priced call from the deferred kind: every deferred request in this file went to /interactions with the deferred tier', () => {
    const creates = fake.creates();
    assert.ok(creates.length > 10);
    for (const c of creates) {
        assert.equal(c.body.service_tier, 'deferred');
        assert.equal(c.body.background, true);
        assert.equal(c.body.store, true);
    }
    const generate = fake.log.filter(e => /GenerateContent$/i.test(e.path));
    assert.equal(generate.length, 2, 'only the two standard-kind calls of the test above');
    assert.ok(deferredPaths().every(e => !/generateContent/i.test(e.path)));
});
