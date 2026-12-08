// Google Gemini, the server half: three kinds of connection, translated to and from the app's neutral
// vocabulary:
//   1. "gemini" -> Google AI Studio (https://generativelanguage.googleapis.com/v1beta), an AI Studio API key
//   2. "vertex" -> Google Vertex AI (aiplatform.googleapis.com), an express-mode API key, an OAuth access
//      token (ya29.), or a pasted service-account / gcloud application-default credentials JSON
//   3. "vertex-deferred" -> Vertex AI's Deferred tier (half price, queued) over the Interactions API, with
//      the same credentials as "vertex"; see deferred.js
// 1 and 2 speak generateContent; 3 speaks interactions.create / get / cancel.

import { createSign, createHash } from 'node:crypto';
import {
    DEFERRED_KIND, DEFERRED_HOST, DEFERRED_MODELS, API_REVISION, POLL_DEFAULTS, POLL_LIMITS,
    createDeferredRunner, deferredBody, deferredParams,
} from './deferred.js';

const STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta';
// express mode: an API key and no project
const VERTEX_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
// current models refuse a prefill-only conversation, so it opens and ends on the user's turn
const OPENING = '(The conversation begins.)';
const CLOSING = '(The conversation continues.)';
// why the model stopped, in the app's words
const FINISH = {
    STOP: 'stop', MAX_TOKENS: 'length',
    SAFETY: 'content_filter', RECITATION: 'content_filter', BLOCKLIST: 'content_filter',
    PROHIBITED_CONTENT: 'content_filter', SPII: 'content_filter', IMAGE_SAFETY: 'content_filter',
    IMAGE_PROHIBITED_CONTENT: 'content_filter', IMAGE_RECITATION: 'content_filter',
    // the per-request limit with more to come: no continuation token is asked for, so the reply ends there
    CONTINUATION: 'length',
};
const HARM_CATEGORIES = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'];
// Gemini 2.x thinks to a token budget; later models to a named level
const BUDGET = { none: 0, minimal: 512, low: 1024, medium: 8192, high: 24576 };
// levels this host does not name map to the nearest it does
const ALIAS = { xhigh: 'high', max: 'high' };
const BUDGETED = /^gemini-2\./;
const NO_THINKING_OFF = /^gemini-2\.5-pro/;
// the levels a model knows, where it is not low, medium and high (ai.google.dev/gemini-api/docs/thinking)
const LEVELS = [
    [/^gemini-3-pro-preview/, ['low', 'high']],
    [/^gemini-[\d.]+-flash-lite-image/, ['minimal', 'high']],
];
// the models that take minimal (tried live 2026-11-25); Gemini 4, 3.7 and 3.8 Flash, 3.1 Pro and the -latest aliases refuse it, so elsewhere it is low
const TAKES_MINIMAL = /flash-lite|image|^gemini-3-flash|^gemini-3\.[56]-flash/;
// an effort a model lacks becomes the nearest it has, a step up first
const levelFor = (model, picked) => {
    const effort = picked === 'minimal' && !TAKES_MINIMAL.test(model) ? 'low' : picked;
    const known = LEVELS.find(([re]) => re.test(model))?.[1];
    if (!known || known.includes(effort)) return effort;
    const order = ['minimal', 'low', 'medium', 'high'];
    if (!order.includes(effort)) return effort; // a custom word goes up as typed; Gemini refuses it and the Test shows that
    const at = order.indexOf(effort);
    return known.find(l => order.indexOf(l) > at) || known.at(-1);
};
// Gemma takes no system instruction, so its system prompt opens the first user turn instead
const NO_SYSTEM = /^gemma-/;
// Vertex has no model list an express-mode key can read, so this is offered when its list is out of reach
const VERTEX_CATALOG = [
    { id: 'gemini-3.1-pro-preview', contextLength: 1048576, vision: true },
    { id: 'gemini-3-pro-preview', contextLength: 1048576, vision: true },
    { id: 'gemini-3-flash-preview', contextLength: 1048576, vision: true },
    { id: 'gemini-2.5-pro', contextLength: 1048576, vision: true },
    { id: 'gemini-2.5-flash', contextLength: 1048576, vision: true },
    { id: 'gemini-2.5-flash-lite', contextLength: 1048576, vision: true },
    { id: 'gemini-2.0-flash', contextLength: 1048576, vision: true },
    { id: 'gemini-2.0-flash-lite', contextLength: 1048576, vision: true },
];
const DEFAULTS = {
    safety: 'off', brailleSpaces: 'argon', vertexProject: '', vertexLocation: 'global',
    deferredPollSeconds: POLL_DEFAULTS.firstMs / 1000, deferredPollMaxSeconds: POLL_DEFAULTS.maxMs / 1000,
    deferredOnStop: 'cancel', deferredNotes: 'on', deferredStream: 'on',
};
// the key an llm.request filter puts on a call of the deferred kind: { account, probe } (see the hook below)
const MARK_KEY = '_googleAiDeferred';
// the in-flight Deferred list, in this extension's shared folder (ctx.files.shared())
const INFLIGHT_FILE = 'deferred-inflight.json';
const sha = (text) => createHash('sha256').update(String(text)).digest('hex');
const ARGON_OR_NEWER = /argon|gemini-[3-9]/i;

// the last registered Deferred runner's read-only inspect (a GET), for test/diagnose.mjs; nothing else
export const diagnostics = { inspect: null };

export function register(router, ctx) {
    const { LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody, parseSse, translateParams } = ctx.llm.kit;

    // the adapter is handed no db, so the account's settings are read from the last request's
    const dbByProfile = new Map();
    // the deferred kind's requests carry their account, so its settings come from that account's library
    // even when another account holds a connection with the same id
    const dbByAccount = new Map();
    let lastDb = null;
    ctx.hooks.add('llm.request', (req, facts) => {
        if (facts?.db) {
            lastDb = facts.db;
            if (facts.profileId) dbByProfile.set(facts.profileId, facts.db);
            if (facts.db.name) dbByAccount.set(sha(facts.db.name).slice(0, 32), facts.db);
        }
        return markProbe(req, facts);
    });
    // a deferred profile bound to the account its request came from (read by accountSettings)
    const ACCOUNT_OF = Symbol('account');
    const bound = (profile, req) => {
        const account = markOf(req).account;
        return account ? { ...profile, [ACCOUNT_OF]: account } : profile;
    };

    // STOPGAP: an adapter is told neither why it is called nor for which account. The request filter
    // marks a deferred-kind request with one key, which reaches the adapter unchanged
    // (server/llm/service.js buildRequest, withImages). Undocumented; kept to markProbe and markOf.
    //   probe: Settings > AI's Test and Check (purpose 'test') must not queue a billable Deferred turn
    //          Sigma gives up on after 15 s
    //   account: a hash of the account's library file, so two accounts never share a Deferred turn,
    //          and the same across restarts, so a turn from before one can be picked up again
    function markProbe(req, facts) {
        if (facts?.profileKind !== DEFERRED_KIND || !req || typeof req !== 'object') return req;
        const account = facts?.db?.name ? sha(facts.db.name).slice(0, 32) : '';
        return { ...req, [MARK_KEY]: { account, probe: facts?.purpose === 'test' } };
    }
    const markOf = (req) => (req?.[MARK_KEY] && typeof req[MARK_KEY] === 'object' ? req[MARK_KEY] : {});
    const readProbe = (req) => markOf(req).probe === true;

    function accountSettings(profile) {
        const db = (profile?.[ACCOUNT_OF] && dbByAccount.get(profile[ACCOUNT_OF]))
            || (profile?.id && dbByProfile.get(profile.id)) || lastDb;
        if (!db) return { ...DEFAULTS };
        try {
            return {
                safety: String(ctx.setting(db, 'safety') || DEFAULTS.safety),
                brailleSpaces: String(ctx.setting(db, 'brailleSpaces') || DEFAULTS.brailleSpaces),
                vertexProject: String(ctx.setting(db, 'vertexProject') || '').trim(),
                vertexLocation: String(ctx.setting(db, 'vertexLocation') || '').trim() || DEFAULTS.vertexLocation,
                deferredPollSeconds: ctx.setting(db, 'deferredPollSeconds'),
                deferredPollMaxSeconds: ctx.setting(db, 'deferredPollMaxSeconds'),
                deferredOnStop: String(ctx.setting(db, 'deferredOnStop') || DEFAULTS.deferredOnStop),
                deferredNotes: String(ctx.setting(db, 'deferredNotes') || DEFAULTS.deferredNotes),
                deferredStream: String(ctx.setting(db, 'deferredStream') || DEFAULTS.deferredStream),
            };
        } catch {
            return { ...DEFAULTS };
        }
    }

    const modelId = (model) => String(model || '').trim().replace(/^(?:publishers\/google\/)?models\//, '');

    function paramsFor(model) {
        return {
            temperature: 'temperature',
            topP: 'topP',
            topK: 'topK',
            maxTokens: 'maxOutputTokens',
            stop: 'stopSequences',
            presencePenalty: 'presencePenalty',
            frequencyPenalty: 'frequencyPenalty',
            seed: 'seed',
            json: (on, gc) => { if (on) gc.responseMimeType = 'application/json'; },
            // the thought summary is what the app keeps as the reply's reasoning
            reasoning: (r, gc) => {
                if (NO_SYSTEM.test(model)) return;
                const picked = String(r?.effort ?? '');
                const effort = ALIAS[picked] || picked;
                if (BUDGETED.test(model)) {
                    // a token budget has no word to pass, so only a genuinely unknown word falls back to medium
                    let budget = Object.hasOwn(BUDGET, effort) ? BUDGET[effort] : BUDGET.medium;
                    // 2.5 Pro cannot switch thinking off; 128 is the least it takes
                    if (budget === 0 && NO_THINKING_OFF.test(model)) budget = 128;
                    gc.thinkingConfig = budget === 0 ? { thinkingBudget: 0 } : { includeThoughts: true, thinkingBudget: budget };
                } else {
                    // Gemini 3 cannot switch thinking off, so none is its lowest level
                    gc.thinkingConfig = { includeThoughts: true, thinkingLevel: levelFor(model, effort === 'none' ? 'minimal' : effort || 'medium') };
                }
            },
        };
    }

    const textOf = (content) => (typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('') : '');

    // a turn's images go ahead of its text
    const partsOf = (images, text) => [
        ...images.map(i => ({ inlineData: { mimeType: i.mediaType, data: i.data } })),
        ...(text.trim() ? [{ text }] : []),
    ];

    // leading system messages are the system instruction, later ones user turns; empty ones go, and
    // turns of one role in a row become one
    function toContents(list, model) {
        const system = [];
        const contents = [];
        for (const m of Array.isArray(list) ? list : []) {
            const text = textOf(m?.content);
            const images = Array.isArray(m?.images) ? m.images : [];
            if (!text.trim() && !images.length) continue;
            if (m.role === 'system' && !contents.length) { system.push(text); continue; }
            const role = m.role === 'assistant' ? 'model' : 'user';
            const parts = partsOf(images, text);
            if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
            else contents.push({ role, parts });
        }
        if (!contents.length && system.length) contents.push({ role: 'user', parts: [{ text: system.pop() }] });
        if (contents[0]?.role === 'model') contents.unshift({ role: 'user', parts: [{ text: OPENING }] });
        if (contents.at(-1)?.role === 'model') contents.push({ role: 'user', parts: [{ text: CLOSING }] });
        const instruction = system.join('\n\n');
        if (instruction && NO_SYSTEM.test(model)) {
            contents[0].parts.unshift({ text: `${instruction}\n\n` });
            return { contents };
        }
        return { contents, ...(instruction ? { systemInstruction: { parts: [{ text: instruction }] } } : {}) };
    }

    function buildBody(profile, req, model) {
        const body = toContents(req.messages, model);
        const gc = translateParams(req.params || {}, paramsFor(model), {}, { debug: req.debug });
        if (Object.keys(gc).length) body.generationConfig = gc;
        const { safety } = accountSettings(profile);
        if (safety === 'off' || safety === 'none') {
            const threshold = safety === 'off' ? 'OFF' : 'BLOCK_NONE';
            body.safetySettings = HARM_CATEGORIES.map(category => ({ category, threshold }));
        }
        return body;
    }

    async function send(url, init, signal) {
        let resp;
        try {
            resp = await fetch(url, { ...init, signal });
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            throw networkError(err);
        }
        if (!resp.ok) throw classifyUpstream(resp, await boundedErrorText(resp));
        return resp;
    }

    // ---- Vertex credentials ----

    // minted tokens by the credential they came from, each until a minute before it lapses
    const tokens = new Map();

    function serviceAccountAssertion(sa) {
        const now = Math.floor(Date.now() / 1000);
        const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
        const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || TOKEN_URL, iat: now, exp: now + 3600 })}`;
        const signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
        return `${unsigned}.${signature}`;
    }

    async function mintToken(cred, signal) {
        const cacheKey = cred.client_email || cred.refresh_token;
        const cached = tokens.get(cacheKey);
        if (cached && cached.expires > Date.now()) return cached.token;
        let form;
        if (cred.type === 'service_account') {
            if (!cred.client_email || !cred.private_key) throw new LlmError('auth', 'the service-account JSON has no client_email or private_key');
            let assertion;
            try { assertion = serviceAccountAssertion(cred); } catch (err) { throw new LlmError('auth', `the service-account private key could not sign: ${err.message}`); }
            form = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion };
        } else if (cred.type === 'authorized_user') {
            if (!cred.client_id || !cred.client_secret || !cred.refresh_token) throw new LlmError('auth', 'the credentials JSON has no client_id, client_secret or refresh_token');
            form = { grant_type: 'refresh_token', client_id: cred.client_id, client_secret: cred.client_secret, refresh_token: cred.refresh_token };
        } else {
            throw new LlmError('auth', `credentials of type "${cred.type}" are not supported; paste a service_account or authorized_user JSON`);
        }
        const resp = await send(cred.type === 'service_account' && cred.token_uri ? cred.token_uri : TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(form).toString(),
        }, signal);
        const data = await readJsonBody(resp, signal);
        if (!data?.access_token) throw new LlmError('auth', 'Google answered no access token');
        const lifetime = Number.isFinite(data.expires_in) ? data.expires_in : 3600;
        tokens.set(cacheKey, { token: data.access_token, expires: Date.now() + (lifetime - 60) * 1000 });
        return data.access_token;
    }

    // what a Vertex connection's key field holds: an API key, an access token, or a credentials JSON
    async function vertexAuth(profile, signal) {
        const raw = String(profile.api_key || '').trim();
        if (!raw) throw new LlmError('auth', 'a Vertex AI connection needs an API key, an access token or a credentials JSON in its API Key field');
        if (raw.startsWith('{')) {
            let cred;
            try { cred = JSON.parse(raw); } catch { throw new LlmError('auth', 'the API Key field starts like JSON but does not parse'); }
            const token = await mintToken(cred, signal);
            const project = cred.project_id || cred.quota_project_id || '';
            // a user's own credentials bill to a quota project, which the request names
            return { token, project, userProject: cred.type === 'authorized_user' ? project : '' };
        }
        if (/^ya29\./.test(raw)) return { token: raw, project: '' };
        return { key: raw };
    }

    function vertexBase(profile, auth) {
        const raw = String(profile.base_url || '').trim().replace(/\/+$/, '');
        if (raw && raw !== VERTEX_BASE) return raw;
        if (auth.key) return VERTEX_BASE;
        const settings = accountSettings(profile);
        const project = settings.vertexProject || auth.project;
        if (!project) throw new LlmError('bad_request', 'Vertex AI with an access token needs a project: set one in Settings > Extensions > Google Gemini, or a Base URL naming it');
        const location = settings.vertexLocation;
        const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
        return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google`;
    }

    // ---- the two kinds' endpoints ----

    const studio = {
        async endpoint(profile, path) {
            const base = String(profile.base_url || STUDIO_BASE).trim().replace(/\/+$/, '');
            const headers = { 'content-type': 'application/json', ...(profile.api_key ? { 'x-goog-api-key': String(profile.api_key).trim() } : {}) };
            return { url: `${base}${path}`, headers };
        },
    };

    const vertex = {
        async endpoint(profile, path, signal) {
            const auth = await vertexAuth(profile, signal);
            const base = vertexBase(profile, auth);
            const headers = { 'content-type': 'application/json' };
            let url = `${base}${path}`;
            if (auth.key) url += `${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(auth.key)}`;
            else headers.authorization = `Bearer ${auth.token}`;
            if (auth.userProject) headers['x-goog-user-project'] = auth.userProject;
            return { url, headers, auth };
        },
    };

    // ---- replies ----

    // prompt/completion/total as before (completion counts thinking); each figure on its own too, for a
    // ledger. Vertex names the tier that served the call in trafficType (SDK TrafficType).
    const TIERS = { ON_DEMAND: 'standard', ON_DEMAND_PRIORITY: 'priority', ON_DEMAND_FLEX: 'flex', ON_DEMAND_OFFPEAK: 'offpeak', PROVISIONED_THROUGHPUT: 'provisioned' };
    const usageOf = (u) => {
        const prompt = u.promptTokenCount || 0;
        const output = u.candidatesTokenCount || 0;
        const thinking = u.thoughtsTokenCount || 0;
        const completion = output + thinking;
        return {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: u.totalTokenCount || prompt + completion,
            input_tokens: prompt,
            output_tokens: output,
            cached_input_tokens: u.cachedContentTokenCount || 0,
            thinking_tokens: thinking,
            ...(u.trafficType ? { traffic_type: String(u.trafficType), ...(TIERS[u.trafficType] ? { service_tier: TIERS[u.trafficType] } : {}) } : {}),
        };
    };
    const finishOf = (reason) => (reason ? FINISH[reason] || String(reason).toLowerCase() : null);
    const blocked = (data) => {
        const reason = data?.promptFeedback?.blockReason;
        return reason && !data?.candidates?.length ? new LlmError('bad_request', `Gemini blocked the prompt (${reason})`) : null;
    };
    // a mid-stream error carries its HTTP status as its code
    const streamError = (data) => classifyUpstream({ status: Number(data?.error?.code) || 0 }, JSON.stringify(data));

    function shouldCleanBraille(profile, req) {
        const mode = accountSettings(profile).brailleSpaces;
        if (mode === 'off') return false;
        if (mode === 'all') return true;
        const model = modelId(req?.model || profile?.model);
        return ARGON_OR_NEWER.test(model);
    }

    function split(parts, cleanBraille = false) {
        let text = '';
        let reasoning = '';
        for (const p of Array.isArray(parts) ? parts : []) {
            if (typeof p?.text !== 'string') continue;
            if (p.thought) reasoning += p.text; else text += p.text;
        }
        if (cleanBraille && text.includes('\u2800')) text = text.replaceAll('\u2800', ' ');
        return { text, reasoning };
    }

    function makeAdapter(kind, displayName, defaultBaseUrl, door) {
        const prepare = async (profile, req, path, signal) => {
            const model = modelId(req.model || profile.model);
            if (!model) throw new LlmError('bad_request', 'the connection names no model');
            const { url, headers } = await door.endpoint(profile, `/models/${encodeURIComponent(model)}${path}`, signal);
            return { url, headers, body: JSON.stringify(buildBody(profile, req, model)) };
        };

        return {
            kind,
            displayName,
            defaultBaseUrl,
            requiresBaseUrl: false,
            capabilities: { streaming: true, json: true, reasoning: true, vision: true },
            paramTable: paramsFor(''),

            async chat(profile, req, signal) {
                const { url, headers, body } = await prepare(profile, req, ':generateContent', signal);
                const resp = await send(url, { method: 'POST', headers, body }, signal);
                const data = await readJsonBody(resp, signal);
                const refusal = blocked(data);
                if (refusal) throw refusal;
                if (!Array.isArray(data?.candidates)) throw new LlmError('upstream', 'unrecognized response shape');
                const candidate = data.candidates[0] || {};
                const { text, reasoning } = split(candidate.content?.parts, shouldCleanBraille(profile, req));
                return {
                    content: text,
                    ...(reasoning ? { reasoning } : {}),
                    finishReason: finishOf(candidate.finishReason),
                    ...(data.usageMetadata ? { usage: usageOf(data.usageMetadata) } : {}),
                };
            },

            async *chatStream(profile, req, signal) {
                const { url, headers, body } = await prepare(profile, req, ':streamGenerateContent?alt=sse', signal);
                const resp = await send(url, { method: 'POST', headers, body }, signal);
                const cleanBraille = shouldCleanBraille(profile, req);
                let finishReason = null;
                let usage = null;
                let read = false;
                for await (const frame of parseSse(resp.body, signal)) {
                    let data;
                    try { data = JSON.parse(frame.data); } catch { continue; }
                    read = true;
                    if (data?.error) throw streamError(data);
                    const refusal = blocked(data);
                    if (refusal) throw refusal;
                    const candidate = data?.candidates?.[0];
                    const { text, reasoning } = split(candidate?.content?.parts, cleanBraille);
                    if (reasoning) yield { reasoning };
                    if (text) yield { text };
                    if (candidate?.finishReason) finishReason = finishOf(candidate.finishReason);
                    // each frame's usage is the running total
                    if (data?.usageMetadata) usage = usageOf(data.usageMetadata);
                }
                // the stream just closes when it is done, and its last frame names why
                if (!read) throw new LlmError('upstream', 'unrecognized response shape');
                if (!finishReason) throw new LlmError('network', 'the reply stream ended before the endpoint finished the reply', { retryable: true });
                yield { done: { finishReason, ...(usage ? { usage } : {}) } };
            },

            listModels: (profile, signal) => door.listModels(profile, signal),
        };
    }

    studio.listModels = async (profile, signal) => {
        const out = [];
        let pageToken = '';
        do {
            const { url, headers } = await studio.endpoint(profile, `/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
            const resp = await send(url, { method: 'GET', headers }, signal);
            const data = await readJsonBody(resp, signal);
            if (!Array.isArray(data?.models)) throw new LlmError('upstream', 'unrecognized response shape');
            for (const m of data.models) {
                if (!m?.supportedGenerationMethods?.includes('generateContent')) continue;
                const id = modelId(m.name);
                if (!id) continue;
                out.push({
                    id,
                    ...(Number.isFinite(m.inputTokenLimit) && m.inputTokenLimit > 0 ? { contextLength: m.inputTokenLimit } : {}),
                    // every Gemini model reads pictures; the list does not say so of the rest
                    ...(/^gemini-/.test(id) ? { vision: true } : {}),
                });
            }
            pageToken = data.nextPageToken || '';
        } while (pageToken && !signal?.aborted);
        return out.sort((a, b) => a.id.localeCompare(b.id));
    };

    vertex.listModels = async (profile, signal) => {
        // reaching the token endpoint (or not) is what tests a credentials JSON
        const { headers, auth } = await vertex.endpoint(profile, '', signal);
        const ids = new Map(VERTEX_CATALOG.map(m => [m.id, m]));
        // the publisher list wants an access token and lives on v1beta1; an express key checks itself
        // with a tiny count instead
        try {
            if (auth.key) {
                const { url, headers: h } = await vertex.endpoint(profile, '/models/gemini-2.5-flash:countTokens', signal);
                await send(url, { method: 'POST', headers: h, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) }, signal);
            } else {
                const resp = await send('https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200&listAllVersions=false', { method: 'GET', headers }, signal);
                const data = await readJsonBody(resp, signal);
                for (const m of Array.isArray(data?.publisherModels) ? data.publisherModels : []) {
                    const id = modelId(String(m?.name || '').replace(/^publishers\/google\//, ''));
                    if (/^gemini-/.test(id) && !ids.has(id)) ids.set(id, { id, vision: true });
                }
            }
        } catch (err) {
            // a wrong key or token is worth saying; a list Vertex will not hand out is not
            if (err?.name === 'AbortError' || err?.kind === 'auth' || err?.status === 401 || err?.status === 403) throw err;
        }
        return [...ids.values()].sort((a, b) => a.id.localeCompare(b.id));
    };

    ctx.llm.registerAdapter(makeAdapter('gemini', 'Google AI Studio (Gemini API)', STUDIO_BASE, studio));
    ctx.llm.registerAdapter(makeAdapter('vertex', 'Google Vertex AI', VERTEX_BASE, vertex));

    // ---- Vertex AI Deferred tier ----

    // the tier is served on the global endpoint only; another region answers 400 (deferred-tier page),
    // so the Vertex location setting is not used here
    function deferredRoot(profile, auth) {
        const raw = String(profile.base_url || '').trim().replace(/\/+$/, '');
        if (raw && raw !== DEFERRED_HOST && raw !== VERTEX_BASE && raw !== STUDIO_BASE) return raw;
        const project = accountSettings(profile).vertexProject || auth.project;
        if (project) return `${DEFERRED_HOST}/v1/projects/${encodeURIComponent(project)}/locations/global`;
        // an express-mode key without a project: the route @google/genai takes for one (v1beta1, no project)
        if (auth.key) return `${DEFERRED_HOST}/v1beta1`;
        throw new LlmError('bad_request', 'Vertex AI Deferred with an access token needs a project: set one in Settings > Extensions > Google Gemini');
    }

    const deferredDoor = {
        async endpoint(profile, path, signal) {
            const auth = await vertexAuth(profile, signal);
            const headers = { 'content-type': 'application/json', 'api-revision': API_REVISION };
            if (auth.key) headers['x-goog-api-key'] = auth.key;
            else headers.authorization = `Bearer ${auth.token}`;
            if (auth.userProject) headers['x-goog-user-project'] = auth.userProject;
            return { url: `${deferredRoot(profile, auth)}${path}`, headers };
        },
    };

    const seconds = (v, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n * 1000 : fallback;
    };
    const clampPoll = (ms) => Math.min(Math.max(ms, POLL_LIMITS.minMs), POLL_LIMITS.maxMs);
    function deferredOptions(profile) {
        const s = accountSettings(profile);
        const firstMs = clampPoll(seconds(s.deferredPollSeconds, POLL_DEFAULTS.firstMs));
        return {
            firstMs,
            maxMs: Math.max(firstMs, clampPoll(seconds(s.deferredPollMaxSeconds, POLL_DEFAULTS.maxMs))),
            onStop: s.deferredOnStop === 'keep' ? 'keep' : 'cancel',
            notes: s.deferredNotes !== 'off',
            stream: s.deferredStream !== 'off',
        };
    }

    // Which Google identity a connection's API Key field is, unchanged by a token refresh: a credentials
    // JSON's service account (or OAuth client) and project, an express key's hash, and for a pasted
    // access token nothing (the project is in the address, and a token pasted afresh must still join)
    function credentialIdentity(profile) {
        const raw = String(profile?.api_key || '').trim();
        if (raw.startsWith('{')) {
            try {
                const c = JSON.parse(raw);
                return `json:${sha(`${c.client_email || c.client_id || ''}\n${c.project_id || c.quota_project_id || ''}`).slice(0, 32)}`;
            } catch { return 'json:unreadable'; }
        }
        if (/^ya29\./.test(raw)) return 'token';
        return raw ? `key:${sha(raw).slice(0, 32)}` : '';
    }
    const deferredScope = (profile, req) => `${markOf(req).account || ''}|${credentialIdentity(profile)}`;

    // the in-flight list across restarts; ctx.files arrived in api 2.3, a stand-in without it keeps none
    const shared = typeof ctx.files?.shared === 'function' ? ctx.files.shared() : null;
    const inflightStore = shared ? {
        load: () => shared.readJson(INFLIGHT_FILE, []),
        save: (list) => (list.length ? shared.writeJson(INFLIGHT_FILE, list) : shared.remove(INFLIGHT_FILE)),
    } : null;

    const runner = createDeferredRunner({
        kit: ctx.llm.kit,
        endpoint: (profile, path, signal) => deferredDoor.endpoint(profile, path, signal),
        options: deferredOptions,
        store: inflightStore,
        log: (line) => console.log(`[google-ai] deferred: ${line}`),
    });
    diagnostics.inspect = (profile, id, opts) => runner.inspect(profile, id, opts);

    function prepareDeferred(profile, req) {
        const model = modelId(req.model || profile.model);
        if (!model) throw new LlmError('bad_request', 'the connection names no model');
        const generationConfig = translateParams(req.params || {}, deferredParams(model, levelFor), {}, { debug: req.debug });
        const body = deferredBody({ model, shaped: toContents(req.messages, model), generationConfig, safety: accountSettings(profile).safety });
        const cleanBraille = shouldCleanBraille(profile, req);
        const clean = (t) => (cleanBraille && t.includes('\u2800') ? t.replaceAll('\u2800', ' ') : t);
        return { body, clean, scope: deferredScope(profile, req) };
    }

    // Test checks the credentials, the project and the Interactions API with a list read, which bills
    // nothing; Check (pictures) would need a model call, so it is answered with what Google documents
    async function probeAnswer(profile, req, signal) {
        if (req.messages.some(m => Array.isArray(m?.images) && m.images.length)) {
            throw new LlmError('bad_request', 'Check would queue a billable Deferred call that cannot finish in time. Every Deferred-tier Gemini model reads pictures: set Sees pictures to Yes');
        }
        await runner.probe(profile, signal);
        return { content: 'ok', finishReason: 'stop' };
    }

    ctx.llm.registerAdapter({
        kind: DEFERRED_KIND,
        displayName: 'Google Vertex AI (Deferred)',
        defaultBaseUrl: DEFERRED_HOST,
        requiresBaseUrl: false,
        // json: the Interactions reference documents no JSON mode for Vertex, so none is claimed
        capabilities: { streaming: true, json: false, reasoning: true, vision: true, deferred: true },
        paramTable: deferredParams('', null),

        async chat(raw, req, signal) {
            const profile = bound(raw, req);
            if (readProbe(req)) return probeAnswer(profile, req, signal);
            return runner.chat(profile, prepareDeferred(profile, req), signal);
        },

        async *chatStream(raw, req, signal) {
            const profile = bound(raw, req);
            if (readProbe(req)) {
                const out = await probeAnswer(profile, req, signal);
                yield { text: out.content };
                yield { done: { finishReason: out.finishReason } };
                return;
            }
            yield* runner.run(profile, prepareDeferred(profile, req), signal, { live: true });
        },

        async listModels(profile, signal) {
            // the list read is what tests the key, token or JSON and the project; a refusal other than
            // auth (an older revision, a proxy) still leaves the documented list
            try {
                await runner.probe(profile, signal);
            } catch (err) {
                if (err?.name === 'AbortError' || err?.kind === 'auth' || err?.kind === 'bad_request' || err?.status === 401 || err?.status === 403) throw err;
            }
            // every model on the deferred-tier page is multimodal Gemini; their context sizes are not on it
            return DEFERRED_MODELS.map(id => ({ id, vision: true }));
        },
    });
}
