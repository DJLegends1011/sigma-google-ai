// Vertex AI Deferred tier: Gemini through the Interactions API with service_tier "deferred", which
// Google queues for background work and bills at half the Standard pay-as-you-go rate. A turn is
// created with background + store, then polled (and, once it runs, streamed) until it is final.
//
// Sources, read 2026-12-07:
//   docs.cloud.google.com/gemini-enterprise-agent-platform/models/deferred-tier            (updated 2026-12-05)
//   docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/interactions-api (updated 2026-12-03)
//   docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/interactions/developer-guide
//   @google/genai 3.7.0 typings (dist/genai.d.ts) and its node client (dist/node/index.mjs)
//
// Nothing here touches the generateContent kinds: they keep their own code in index.js.

import { createHash } from 'node:crypto';

export const DEFERRED_KIND = 'vertex-deferred';
export const DEFERRED_HOST = 'https://aiplatform.googleapis.com';
// the reference's examples pin this revision, and its step/usage shapes are the ones read below
export const API_REVISION = '2026-05-20';

// "The following mainline Gemini models support the Deferred tier on the global endpoint" (deferred-tier
// page), plus the allowlisted Cyber models. The list is what the model picker offers; a model left off it
// is still sent, and Google answers 400 for one it does not take.
export const DEFERRED_MODELS = [
    'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon',
    'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash',
    'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview',
    'gemini-4-carbon-cyber-permissive', 'gemini-4-argon-cyber-permissive',
];

// not final: poll on (the deferred-tier page's status table)
const PENDING = new Set(['queued', 'in_progress']);
// final with output, and why it stopped in the app's words
const FINISH = { completed: 'stop', incomplete: 'length', requires_continuation: 'length' };
// the categories generateContent's safety settings name, in the Interactions spelling (SDK HarmCategory_2)
export const SAFETY_TYPES = ['harassment', 'hate_speech', 'sexually_explicit', 'dangerous_content'];

// Sigma gives up on a stream that sends nothing for streamIdleMs (120 s) once it has sent anything
// (server/llm/service.js DEFAULT_CFG), so an empty event goes out well inside that while Google works
export const HEARTBEAT_MS = 45000;
export const POLL_LIMITS = { minMs: 1000, maxMs: 60000 };
export const POLL_DEFAULTS = { firstMs: 5000, maxMs: 30000 };
// a poll that cannot reach Google is tried this many times in a row before the reply fails
const NETWORK_TRIES = 5;
// stored interactions live 7 days (deferred-tier page, "Quotas, payload limits, and retention")
const KEEP_MS = 7 * 24 * 3600 * 1000;
const CANCEL_TIMEOUT_MS = 15000;
// a create runs to its answer even after a Stop, so the id it answers can be cancelled
const CREATE_TIMEOUT_MS = 60000;
const STREAM_TRIES = 3;
// a stream open this long with no event from Google is closed and the poll takes over again
const STREAM_SILENT_MS = 10 * 60 * 1000;

// ---- request ----

/** The neutral params this kind honours, as the Interactions generation_config names them. */
export function deferredParams(model, levelFor) {
    return {
        temperature: 'temperature',
        topP: 'top_p',
        maxTokens: 'max_output_tokens',
        stop: 'stop_sequences',
        seed: 'seed',
        reasoning: (r, gc) => {
            const effort = String(r?.effort || '');
            gc.thinking_level = thinkingLevel(model, effort, levelFor);
            gc.thinking_summaries = effort === 'none' ? 'none' : 'auto';
        },
    };
}

/** A Sigma effort as an Interactions thinking_level: minimal, low, medium or high (the reference's list). */
export function thinkingLevel(model, effort, levelFor = null) {
    const e = String(effort || '');
    const level = e === 'none' || e === 'minimal' ? 'minimal'
        : ['low', 'medium', 'high'].includes(e) ? e
            : e === 'xhigh' || e === 'max' ? 'high'
                : 'medium';
    return typeof levelFor === 'function' ? levelFor(model, level) : level;
}

/** generateContent contents (what index.js toContents builds) as Interactions input steps. */
export function toInteraction(shaped) {
    const input = (shaped?.contents || []).map(c => ({
        type: c.role === 'model' ? 'model_output' : 'user_input',
        content: (c.parts || []).map(p => (p.inlineData
            ? { type: 'image', data: p.inlineData.data, mime_type: p.inlineData.mimeType }
            : { type: 'text', text: String(p.text ?? '') })),
    }));
    const system = (shaped?.systemInstruction?.parts || []).map(p => p.text || '').join('');
    return { input, ...(system ? { system_instruction: system } : {}) };
}

/** The interactions.create body: always deferred, background and stored, the three flags the tier demands. */
export function deferredBody({ model, shaped, generationConfig, safety }) {
    const body = { model, ...toInteraction(shaped) };
    if (generationConfig && Object.keys(generationConfig).length) body.generation_config = generationConfig;
    if (safety === 'off' || safety === 'none') {
        const threshold = safety === 'off' ? 'off' : 'block_none';
        body.safety_settings = SAFETY_TYPES.map(type => ({ type, threshold }));
    }
    body.service_tier = 'deferred';
    body.background = true;
    body.store = true;
    return body;
}

// ---- answer ----

const textsOf = (v) => (Array.isArray(v) ? v : v ? [v] : [])
    .filter(c => c && (c.type === undefined || c.type === 'text') && typeof c.text === 'string')
    .map(c => c.text).join('');

/** An Interaction's reply text and thought summary. */
export function readOutput(interaction) {
    let text = '';
    let reasoning = '';
    const steps = Array.isArray(interaction?.steps) ? interaction.steps
        : Array.isArray(interaction?.outputs) ? interaction.outputs : [];
    for (const s of steps) {
        if (s?.type === 'model_output') text += textsOf(s.content);
        else if (s?.type === 'thought') reasoning += textsOf(s.summary);
        else if (s?.type === 'text' && typeof s.text === 'string') text += s.text;
    }
    if (!text && typeof interaction?.output_text === 'string') text = interaction.output_text;
    return { text, reasoning };
}

/**
 * An Interaction's usage in Sigma's usage shape: prompt/completion/total as before (completion counts
 * thinking, as the generateContent kinds do), and each figure on its own for a ledger.
 */
export function deferredUsage(u, tier) {
    if (!u || typeof u !== 'object') return null;
    const n = (v) => (Number.isFinite(v) ? v : 0);
    const input = n(u.total_input_tokens);
    const output = n(u.total_output_tokens);
    const thinking = n(u.total_thought_tokens);
    const cached = n(u.total_cached_tokens);
    const tool = n(u.total_tool_use_tokens);
    return {
        prompt_tokens: input,
        completion_tokens: output + thinking,
        // Google's own total is input + output + thought (the reference's stream example: 533 + 27 + 230 = 790)
        total_tokens: n(u.total_tokens) || input + output + thinking,
        input_tokens: input,
        output_tokens: output,
        cached_input_tokens: cached,
        thinking_tokens: thinking,
        ...(tool ? { tool_use_tokens: tool } : {}),
        ...(tier ? { service_tier: String(tier) } : {}),
    };
}

/** What a failed turn says, from `errors` (reference) or `error` (deferred-tier page). */
export function failureText(interaction) {
    const list = [
        ...(Array.isArray(interaction?.errors) ? interaction.errors : []),
        ...(interaction?.error ? [interaction.error] : []),
    ];
    return list.map(e => (typeof e === 'string' ? e : e?.message || e?.code || '')).filter(Boolean).join('; ');
}

const thoughtDelta = (delta) => textsOf(delta?.content);

/** The tier an answer names, normalised ('deferred', 'SERVICE_TIER_DEFERRED' -> 'deferred'), or null when it names none. */
// the exact spellings of the Deferred tier: the Interactions API's own, and the proto enum name
const DEFERRED_SPELLINGS = new Set(['deferred', 'SERVICE_TIER_DEFERRED']);
export function tierOf(answer) {
    const raw = rawTier(answer);
    if (raw == null || raw === '') return null;
    if (typeof raw !== 'string') return `not a tier: ${JSON.stringify(raw)}`;
    return DEFERRED_SPELLINGS.has(raw) ? 'deferred' : raw;
}
const rawTier = (answer) => (answer && typeof answer === 'object' ? (answer.service_tier ?? answer.serviceTier ?? null) : null);

/** Credentials out of a line bound for a log. */
export function redactText(text) {
    return String(text)
        .replace(/(ya29\.)[\w.-]+/g, '$1<redacted>')
        .replace(/AIza[\w-]{20,}/g, 'AIza<redacted>')
        .replace(/\bAQ\.[\w.-]+/g, 'AQ.<redacted>')
        .replace(/(key=)[^&\s"]+/gi, '$1<redacted>')
        .replace(/(Bearer\s+)[\w.-]+/gi, '$1<redacted>')
        .replace(/-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g, '<redacted key>');
}

/** One line about an interaction for the log: id, status, tier as named, model, field names; no text. */
function describe(answer) {
    if (!answer || typeof answer !== 'object') return `not an interaction (${typeof answer})`;
    return redactText(JSON.stringify({
        id: answer.id ?? null, status: answer.status ?? null, service_tier: rawTier(answer), model: answer.model ?? null,
        fields: Object.keys(answer).sort(),
    }));
}

/** An interaction for a log or a diagnosis: prompt and reply text replaced by their length. */
export function redactInteraction(value, depth = 0) {
    if (depth > 8 || value == null) return value;
    if (Array.isArray(value)) return value.map(v => redactInteraction(v, depth + 1));
    if (typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (['text', 'data', 'signature', 'system_instruction'].includes(k) && typeof v === 'string') out[k] = `<${v.length} chars>`;
        else if (k === 'input' && typeof v === 'string') out[k] = `<${v.length} chars>`;
        else out[k] = redactInteraction(v, depth + 1);
    }
    return out;
}

// ---- the runner ----

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); };
    if (signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
});

const isAbort = (err, signal) => err?.name === 'AbortError' || !!signal?.aborted;
const TICK = Symbol('tick');

/**
 * The deferred tier's create / poll / stream / cancel loop.
 * deps:
 *   kit: Sigma's ctx.llm.kit (LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody, parseSse)
 *   endpoint(profile, path, signal) -> { url, headers }   fresh credentials on every call
 *   options(profile) -> { firstMs, maxMs, onStop: 'cancel'|'keep', notes: boolean, stream: boolean }
 *   store?: { load() -> entries[], save(entries) }   the in-flight list kept across restarts
 *   sleep?(ms, signal), now?(), heartbeatMs?, silentMs?, log?(line)
 */
export function createDeferredRunner(deps) {
    const { kit, endpoint, options } = deps;
    const { LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody, parseSse } = kit;
    const sleep = deps.sleep || defaultSleep;
    const now = deps.now || (() => Date.now());
    const heartbeatMs = deps.heartbeatMs || HEARTBEAT_MS;
    const silentMs = deps.silentMs || STREAM_SILENT_MS;
    // every line is scrubbed here, whatever a call site passes
    const log = deps.log ? (line) => deps.log(redactText(line)) : () => {};
    // one entry per request in flight (or finished with nobody there to take it), by the request's
    // fingerprint: the same request again joins it instead of queueing (and paying for) a second turn
    const jobs = new Map();
    const store = deps.store || null;

    // what survives a restart: ids, hashes and times, never a prompt, a reply or a credential
    function persist() {
        if (!store) return;
        const list = [];
        for (const j of jobs.values()) {
            if (j.id) list.push({ key: j.key, id: j.id, scope: j.scope, profileId: j.profileId, model: j.model, created: j.created, status: j.status });
        }
        try { store.save(list); } catch (err) { log(`could not save the in-flight list: ${err?.message || err}`); }
    }
    function drop(key, job) {
        if (jobs.get(key) !== job) return false;
        jobs.delete(key);
        persist();
        return true;
    }
    // a restart's leftovers: each is joinable by the same request again, and settled (cancelled or kept,
    // per the Stop setting) the first time its connection is used for anything else
    if (store) {
        let saved = [];
        try { saved = store.load() || []; } catch (err) { log(`could not read the in-flight list: ${err?.message || err}`); }
        for (const e of Array.isArray(saved) ? saved : []) {
            if (!e || typeof e.key !== 'string' || typeof e.id !== 'string' || jobs.has(e.key)) continue;
            jobs.set(e.key, {
                id: e.id, key: e.key, scope: String(e.scope ?? ''), profileId: String(e.profileId ?? ''), model: String(e.model ?? ''),
                created: Number(e.created) || 0, status: String(e.status || 'queued'), attached: 0, restored: true, ready: Promise.resolve(),
            });
        }
        if (jobs.size) log(`${jobs.size} Deferred request(s) from before the restart are still tracked`);
    }

    async function fetchUpstream(profile, method, path, body, signal) {
        const { url, headers } = await endpoint(profile, path, signal);
        let resp;
        try {
            resp = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), signal });
        } catch (err) {
            if (isAbort(err, signal)) throw new DOMException('aborted', 'AbortError');
            throw networkError(err);
        }
        return resp;
    }

    async function create(profile, json) {
        const signal = AbortSignal.timeout(CREATE_TIMEOUT_MS);
        let resp;
        try {
            resp = await fetchUpstream(profile, 'POST', '/interactions', json, signal);
        } catch (err) {
            // the request may have reached Google: sending it again could queue (and bill) it twice
            if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
                throw new LlmError('network', `Google did not answer the Deferred request within ${CREATE_TIMEOUT_MS / 1000}s. It may or may not have been queued, so it was not sent again; send it again yourself to retry`, { retryable: false });
            }
            if (err?.kind === 'network') {
                throw new LlmError('network', `${err.message}. The Deferred request may or may not have been queued, so it was not sent again; send it again yourself to retry`, { retryable: false });
            }
            throw err;
        }
        if (!resp.ok) {
            const text = await boundedErrorText(resp);
            log(`create answered ${resp.status}: ${redactText(text).slice(0, 500)}`);
            const err = hinted(classifyUpstream(resp, text));
            // a 408 or 5xx may come after Google queued the turn: Sigma's own retry would queue (and bill) a
            // second one. No create is ever resent by Sigma: a billable submission is the user's to repeat,
            // so a 429 (not accepted) is final too, and says so.
            if (err.status === 408 || err.status >= 500) {
                err.message = `${err.message} (the Deferred request may or may not have been queued, so it was not sent again)`;
            } else if (err.status === 429) {
                err.message = `${err.message} (Google did not accept the Deferred request; it was not sent again)`;
            }
            err.retryable = false;
            throw err;
        }
        // Google has accepted the create once it answers 200: a body that breaks off or times out now must
        // never reach Sigma as retryable, or Sigma would submit (and bill) a second turn
        let data;
        try {
            data = await readJsonBody(resp, signal);
        } catch (err) {
            log(`create answered ${resp.status}, but its body could not be read: ${err?.name || ''} ${err?.message || err}`);
            throw new LlmError('network', 'Google accepted the Deferred request but its answer broke off, so its id is not known. It may be queued (and billed when it runs); it was not sent again. Send it again yourself only if no reply turns up', { retryable: false });
        }
        log(`create answered ${resp.status}: ${describe(data)}`);
        if (!data?.id) throw new LlmError('upstream', 'Google answered the Deferred request without an interaction id');
        // Every request asks for the Deferred tier; it runs only once Google confirms it, and anything
        // else is cancelled (free while queued). The create answer may name the tier or leave it out (seen
        // live 2026-12-07: left out, while the stored interaction said "deferred"); when it is left out,
        // Google's own record of the interaction decides, read with a GET, which bills nothing.
        const said = tierOf(data);
        if (said === 'deferred') return data;
        let record = null;
        if (said === null) {
            try {
                record = await getInteraction(profile, data.id, AbortSignal.timeout(CANCEL_TIMEOUT_MS));
                log(`create named no tier; the stored interaction ${data.id} says: ${describe(record)}`);
            } catch (err) {
                log(`create named no tier, and reading ${data.id} back failed: ${redactText(err?.message || err)}`);
            }
            if (record?.id === data.id && tierOf(record) === 'deferred') return { ...data, status: record.status || data.status };
        }
        await cancelQuietly(profile, data.id);
        const seen = said !== null ? `the answer said service_tier ${JSON.stringify(rawTier(data))}`
            : record ? `the answer named no tier and the stored interaction says ${JSON.stringify(rawTier(record) ?? null)}`
                : 'the answer named no tier and the interaction could not be read back';
        throw new LlmError('upstream', `Google did not confirm the Deferred tier for this request (${seen}), so it was cancelled instead of running at another rate`);
    }

    // a 400 on create names the usual causes from the deferred-tier page's troubleshooting table
    function hinted(err) {
        if (err?.status === 400) {
            err.message = `${err.message} (the Deferred tier needs the global endpoint, a supported model, and a project that allows stored interactions)`;
        }
        return err;
    }

    async function getInteraction(profile, id, signal) {
        const resp = await fetchUpstream(profile, 'GET', `/interactions/${encodeURIComponent(id)}`, undefined, signal);
        if (!resp.ok) {
            const text = await boundedErrorText(resp);
            log(`poll of ${id} answered ${resp.status}: ${redactText(text).slice(0, 300)}`);
            throw classifyUpstream(resp, text);
        }
        const data = await readJsonBody(resp, signal);
        if (!data || typeof data !== 'object') throw new LlmError('upstream', 'Google answered the poll with no interaction', { retryable: true });
        return data;
    }

    async function cancelQuietly(profile, id) {
        try {
            const signal = AbortSignal.timeout(CANCEL_TIMEOUT_MS);
            const resp = await fetchUpstream(profile, 'POST', `/interactions/${encodeURIComponent(id)}/cancel`, '', signal);
            // 409: already final, nothing to stop (and if it completed, it was billed)
            if (resp.status === 409) log(`cancel of ${id}: it had already finished (409), so nothing was stopped`);
            else if (!resp.ok) log(`cancel of ${id} answered ${resp.status}: ${redactText(await boundedErrorText(resp)).slice(0, 300)}`);
            else log(`cancelled ${id}`);
        } catch (err) {
            log(`cancel of ${id} failed: ${err?.message || err}`);
        }
    }

    // scope: the account and the credential's identity (stable across token refreshes; see index.js
    // deferredScope). The collection URL names the project. A token pasted afresh still joins.
    function fingerprint(profile, scope, collection, json) {
        return createHash('sha256').update(`${profile?.id ?? ''}\n${scope}\n${collection}\n${json}`).digest('hex');
    }

    function sweep() {
        const cutoff = now() - KEEP_MS;
        let changed = false;
        for (const [k, j] of jobs) if (j.created < cutoff) { jobs.delete(k); changed = true; }
        if (changed) persist();
    }

    // restored turns of this connection and scope that the current request is not: under 'cancel' they
    // are stopped at Google (the restart dropped their page, as a closed tab does); under 'keep' they wait
    async function settleRestored(profile, scope, opts, currentKey) {
        if (opts.onStop !== 'cancel') return;
        for (const [k, j] of [...jobs]) {
            if (!j.restored || k === currentKey || j.attached > 0 || j.profileId !== String(profile?.id ?? '') || j.scope !== scope) continue;
            // another request may have settled it meanwhile
            if (!drop(k, j)) continue;
            log(`cancelling ${j.id}, left from before the restart`);
            await cancelQuietly(profile, j.id);
        }
    }

    // races one pending read with a heartbeat clock
    function tick(ms) {
        let t;
        const p = new Promise(resolve => { t = setTimeout(() => resolve(TICK), ms); });
        return { p, clear: () => clearTimeout(t) };
    }

    /**
     * Follow a running turn's server-sent events: text and thought deltas out as they come, an empty
     * event when Google is quiet. Answers 'ended' (the stream closed or said the turn is over),
     * 'refused' (Google will not stream it), or 'dropped' (the connection broke; poll and resume).
     */
    async function* follow(profile, job, state, signal, clean) {
        const path = `/interactions/${encodeURIComponent(job.id)}?stream=true${state.lastEventId ? `&last_event_id=${encodeURIComponent(state.lastEventId)}` : ''}`;
        // its own signal, so leaving early closes the connection instead of leaving it open
        const inner = new AbortController();
        const onAbort = () => inner.abort();
        if (signal?.aborted) inner.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
        let resp;
        let pending = null;
        try {
            try {
                resp = await fetchUpstream(profile, 'GET', path, undefined, inner.signal);
            } catch (err) {
                if (isAbort(err, signal)) throw new DOMException('aborted', 'AbortError');
                return 'dropped';
            }
            if (!resp.ok) {
                const err = classifyUpstream(resp, await boundedErrorText(resp));
                if (err.kind === 'auth') throw err;
                log(`stream of ${job.id} refused (${resp.status}): ${err.message}`);
                return resp.status >= 500 || resp.status === 429 ? 'dropped' : 'refused';
            }
            const it = parseSse(resp.body, inner.signal)[Symbol.asyncIterator]();
            pending = it.next();
            let quiet = 0;
            for (;;) {
                const clock = tick(heartbeatMs);
                let r;
                try {
                    r = await Promise.race([pending, clock.p]);
                } catch (err) {
                    if (isAbort(err, signal)) throw new DOMException('aborted', 'AbortError');
                    return 'dropped';
                } finally {
                    clock.clear();
                }
                if (r === TICK) {
                    quiet += heartbeatMs;
                    if (quiet >= silentMs) { log(`stream of ${job.id} silent for ${Math.round(quiet / 1000)}s; polling instead`); return 'dropped'; }
                    yield {};
                    continue;
                }
                quiet = 0;
                if (r.done) return 'ended';
                pending = it.next();
                const raw = r.value?.data;
                if (!raw || raw === '[DONE]') { if (raw === '[DONE]') return 'ended'; continue; }
                let ev;
                try { ev = JSON.parse(raw); } catch { continue; }
                if (typeof ev?.event_id === 'string' && ev.event_id) state.lastEventId = ev.event_id;
                const type = ev?.event_type || r.value?.event;
                if (type === 'step.delta') {
                    const d = ev.delta;
                    if (d?.type === 'text' && typeof d.text === 'string' && d.text) {
                        state.text += d.text;
                        const text = clean(d.text);
                        if (text) yield { text };
                    } else if (d?.type === 'thought_summary') {
                        const reasoning = thoughtDelta(d);
                        if (reasoning) { state.reasoning += reasoning; yield { reasoning }; }
                    }
                } else if (type === 'interaction.completed') {
                    return 'ended';
                } else if (type === 'interaction.status_update' && ev.status && !PENDING.has(ev.status)) {
                    return 'ended';
                } else if (type === 'error') {
                    log(`stream of ${job.id} sent an error: ${ev.error?.message || ev.error?.code || 'unknown'}`);
                    return 'ended';
                }
            }
        } finally {
            signal?.removeEventListener('abort', onAbort);
            // a read still out rejects once the connection closes; nobody waits on it now
            pending?.catch(() => {});
            inner.abort();
        }
    }

    function note(status, job, opts) {
        if (status === 'queued') {
            return `Deferred tier: queued at Google (interaction ${job.id}). A reply can take minutes or hours.${opts.onStop === 'cancel' ? ' Stop cancels it, free of charge while it is still queued.' : ''}\n\n`;
        }
        if (status === 'in_progress') return `Deferred tier: running (interaction ${job.id}).\n\n`;
        return '';
    }

    /**
     * One deferred turn as Sigma stream events. live: streaming (notes, SSE, heartbeats), else a
     * plain poll for the non-stream path.
     */
    async function* run(profile, { body, clean = (t) => t, scope = '' }, signal, { live = true } = {}) {
        const opts = options(profile);
        const json = JSON.stringify(body);
        const { url: collection } = await endpoint(profile, '/interactions', signal);
        sweep();
        const key = fingerprint(profile, scope, collection, json);
        await settleRestored(profile, scope, opts, key);
        let job = jobs.get(key);
        if (job) {
            log(`joined ${job.id || 'a request being queued'} (${job.status}${job.restored ? ', from before the restart' : ''}) instead of queueing the same request again`);
        } else {
            // in the map before the create is answered, so a second request sent meanwhile joins this one
            const fresh = { id: null, key, scope, profileId: String(profile?.id ?? ''), model: String(body.model || ''), created: now(), status: 'creating', attached: 0 };
            fresh.ready = create(profile, json).then((c) => {
                fresh.id = c.id;
                fresh.status = c.status || 'queued';
                log(`queued ${fresh.id} (${body.model})`);
                if (jobs.get(key) === fresh) persist();
            });
            fresh.ready.catch(() => { drop(key, fresh); });
            jobs.set(key, fresh);
            job = fresh;
        }
        job.attached++;
        // a live request owns it now: from here it is settled like any other turn, not as a leftover
        job.restored = false;
        let finished = false;
        const state = { text: '', reasoning: '', lastEventId: null };
        try {
            // a failed create fails every request that waited on it; a Stop during it is seen next
            await job.ready;
            if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
            // an event at once: Sigma's wait for the first one (streamFirstMs) must not run out in the queue
            if (live) yield {};
            let delay = opts.firstMs;
            let noted = null;
            let streamable = live && opts.stream;
            let streamTries = 0;
            let streamEnded = false;
            let netFails = 0;
            for (;;) {
                let it;
                try {
                    it = await getInteraction(profile, job.id, signal);
                    netFails = 0;
                } catch (err) {
                    if (isAbort(err, signal)) throw new DOMException('aborted', 'AbortError');
                    if (err?.status === 404) {
                        finished = true;
                        drop(key, job);
                        throw new LlmError('upstream', `the Deferred interaction ${job.id} no longer exists at Google (deleted, or past its 7-day retention)`);
                    }
                    if ((err?.kind === 'network' || err?.retryable) && ++netFails < NETWORK_TRIES) {
                        if (live) yield {};
                        await sleep(delay, signal);
                        continue;
                    }
                    if (err && typeof err.message === 'string') err.message = `${err.message} (polling Deferred interaction ${job.id}; it was not cancelled, and sending the same request again picks it up)`;
                    throw err;
                }
                const status = String(it.status || '');
                if (status !== job.status) log(`${job.id}: ${job.status} -> ${status}`);
                job.status = status;
                if (PENDING.has(status)) {
                    if (live && opts.notes && status !== noted) {
                        noted = status;
                        const text = note(status, job, opts);
                        if (text) yield { reasoning: text };
                    }
                    if (status === 'in_progress' && streamable) {
                        // a stream that just said "over" while the poll still reads running: wait a beat first
                        if (streamEnded) { if (live) yield {}; await sleep(delay, signal); streamEnded = false; continue; }
                        const how = yield* follow(profile, job, state, signal, clean);
                        if (how === 'refused') streamable = false;
                        else if (how === 'dropped' && ++streamTries >= STREAM_TRIES) streamable = false;
                        // the stream said it is over (or broke): the poll reads the final state and usage
                        if (how === 'ended') streamEnded = true;
                        else { yield {}; await sleep(delay, signal); }
                        continue;
                    }
                    if (live) yield {};
                    await sleep(delay, signal);
                    delay = Math.min(delay * 2, opts.maxMs);
                    continue;
                }
                finished = true;
                drop(key, job);
                yield* settle(it, state, clean, job);
                return;
            }
        } catch (err) {
            // Sigma does not log a failed generation (server/index.js error handler), so it is said here
            if (err?.name !== 'AbortError') log(`${job.id || 'request'} failed: ${redactText(err?.message || err)}`);
            throw err;
        } finally {
            job.attached--;
            // a stop or a dropped page: under 'cancel' the turn is stopped at Google, unless another
            // request for the same thing is still waiting on it
            if (!finished && job.id && signal?.aborted && opts.onStop === 'cancel' && job.attached <= 0 && drop(key, job)) {
                await cancelQuietly(profile, job.id);
            }
        }
    }

    // a final Interaction as the reply's remaining events and its done
    function* settle(it, state, clean, job) {
        const status = String(it.status || '');
        if (status === 'failed') {
            const why = failureText(it);
            throw new LlmError('upstream', `the Deferred interaction ${job.id} failed${why ? `: ${why}` : ''} (a failed turn is not billed)`);
        }
        if (status === 'cancelled') throw new LlmError('upstream', `the Deferred interaction ${job.id} was cancelled before it finished`);
        if (status === 'requires_action') throw new LlmError('upstream', `the Deferred interaction ${job.id} stopped on a tool call, which this connection does not offer`);
        if (!(status in FINISH)) throw new LlmError('upstream', `the Deferred interaction ${job.id} ended with an unknown status "${status}"`);
        const { text, reasoning } = readOutput(it);
        // what streamed already is not sent again; a final text that does not continue it wins only when nothing streamed
        const restReasoning = reasoning.startsWith(state.reasoning) ? reasoning.slice(state.reasoning.length) : (state.reasoning ? '' : reasoning);
        const restText = text.startsWith(state.text) ? text.slice(state.text.length) : (state.text ? '' : text);
        if (restReasoning) yield { reasoning: restReasoning };
        const cleaned = restText ? clean(restText) : '';
        if (cleaned) yield { text: cleaned };
        // the tier as Google's final record names it, never assumed: a record without one says so
        const t = tierOf(it);
        const usage = deferredUsage(it.usage, t === null ? 'unreported' : t);
        yield { done: { finishReason: FINISH[status], ...(usage ? { usage } : {}) } };
    }

    return {
        run,
        async chat(profile, prepared, signal) {
            let content = '';
            let reasoning = '';
            let done = null;
            for await (const ev of run(profile, prepared, signal, { live: false })) {
                if (typeof ev.text === 'string') content += ev.text;
                if (typeof ev.reasoning === 'string') reasoning += ev.reasoning;
                if (ev.done) done = ev.done;
            }
            return {
                content,
                ...(reasoning ? { reasoning } : {}),
                finishReason: done?.finishReason ?? null,
                ...(done?.usage ? { usage: done.usage } : {}),
            };
        },
        /**
         * One interaction as Google answers it (a GET, which bills nothing), for diagnosis: the HTTP
         * status and the body with every steps/text content dropped. headers lets a caller try another
         * Api-Revision; credentials never appear in what it returns.
         */
        async inspect(profile, id, { headers = null } = {}) {
            const { url, headers: h } = await endpoint(profile, `/interactions/${encodeURIComponent(id)}`);
            const merged = { ...h, ...(headers || {}) };
            for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
            let resp;
            try {
                resp = await fetch(url, { method: 'GET', headers: merged, signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) });
            } catch (err) {
                return { httpStatus: null, error: redactText(err?.message || err) };
            }
            const text = await resp.text().catch(() => '');
            let body = null;
            try { body = JSON.parse(text); } catch { body = redactText(text).slice(0, 2000); }
            return { httpStatus: resp.status, revisionSent: merged['api-revision'] ?? null, body: redactInteraction(body) };
        },
        /** A request Sigma will not wait for (Test): reads the interaction list, which bills nothing. */
        async probe(profile, signal) {
            const resp = await fetchUpstream(profile, 'GET', '/interactions?page_size=1', undefined, signal);
            if (!resp.ok) throw classifyUpstream(resp, await boundedErrorText(resp));
            return true;
        },
        jobs,
    };
}
