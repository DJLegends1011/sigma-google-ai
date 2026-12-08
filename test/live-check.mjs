// Live check of the Vertex AI Deferred kind against the user's own running Sigma.
//
//   node test/live-check.mjs --profile "<connection name or id>"                     free checks only
//   node test/live-check.mjs --profile "<connection name or id>" --approve-billing   + ONE billable call
//
// Free (nothing billed): the connection exists, is kind vertex-deferred on gemini-3.5-flash-lite,
// Test passes (a list read of stored interactions) and the model list answers.
// Billable (only with --approve-billing): one short streamed request through Sigma's own /api/llm/chat,
// a few input tokens and at most --max-tokens output tokens, billed at the Deferred rate. It records
// every event with its time, the reply, finishReason and usage, and checks usage.service_tier is
// "deferred". --wait-minutes (default 30) caps the wait; on the cap the request is aborted, which cancels
// it at Google under the default Stop setting (free while still queued).
// It never reads or prints the connection's key. Not run by npm test (no .test. in the name).

const args = process.argv.slice(2);
const opt = (name, fallback = null) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const flag = (name) => args.includes(`--${name}`);
const BASE = opt('base', 'http://127.0.0.1:7788');
const WANT = opt('profile');
const MODEL = opt('model', 'gemini-3.5-flash-lite');
const MAX_TOKENS = Math.max(1, Math.min(8192, Number(opt('max-tokens', '32')) || 32));
const WAIT_MS = Math.max(1, Number(opt('wait-minutes', '30')) || 30) * 60000;
const PROMPT = 'Reply with exactly one word: ok';

const out = { base: BASE, model: MODEL, maxTokens: MAX_TOKENS, steps: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, ...detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` ${JSON.stringify(detail)}` : ''}`); return ok; };
const api = async (path, method = 'GET', body = null, extra = {}) => fetch(`${BASE}/api${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, ...extra,
});

async function main() {
    if (!WANT) throw new Error('name the connection: --profile "<name or id>"');
    const health = await (await api('/health')).json();
    step('Sigma answers', health?.ok === true, { version: health?.version });

    const exts = await (await api('/extensions')).json();
    const gai = (Array.isArray(exts) ? exts : exts.extensions || []).find(e => e.id === 'google-ai');
    if (!step('google-ai is v1.1.0 or later', !!gai && gai.version >= '1.1.0', { version: gai?.version })) return;

    const profiles = await (await api('/llm/profiles')).json();
    const list = Array.isArray(profiles) ? profiles : profiles.profiles || [];
    const p = list.find(x => x.id === WANT) || list.find(x => x.name === WANT);
    if (!step('the connection exists', !!p, { wanted: WANT })) return;
    out.profileId = p.id;
    if (!step('it is a Deferred connection', p.kind === 'vertex-deferred', { kind: p.kind })) return;
    if (!step(`its model is ${MODEL}`, p.model === MODEL, { model: p.model })) return;

    const t = await (await api('/llm/test', 'POST', { profileId: p.id })).json();
    if (!step('Test passes (free list read)', t?.ok === true, t?.ok ? undefined : { kind: t?.kind, error: t?.error })) return;
    const models = await (await api('/llm/models', 'POST', { profileId: p.id })).json();
    step('the model list answers', Array.isArray(models) && models.some(m => m.id === MODEL), { count: Array.isArray(models) ? models.length : null });

    if (!flag('approve-billing')) {
        console.log('\nFree checks done. The billable step was NOT run (pass --approve-billing to send one request).');
        return;
    }

    console.log(`\nSending ONE billable Deferred request: "${PROMPT}", max ${MAX_TOKENS} output tokens, wait cap ${WAIT_MS / 60000} min.`);
    const ac = new AbortController();
    const cap = setTimeout(() => ac.abort(), WAIT_MS);
    const t0 = Date.now();
    const events = [];
    let text = '';
    let reasoning = '';
    let done = null;
    let error = null;
    try {
        const resp = await api('/llm/chat', 'POST', {
            profileId: p.id, stream: true, messages: [{ role: 'user', content: PROMPT }],
            params: { maxTokens: MAX_TOKENS, temperature: 0, reasoning: { effort: 'minimal' } },
        }, { signal: ac.signal });
        step('the request was accepted', resp.ok, { status: resp.status });
        if (!resp.ok) {
            // the error Sigma answers before a stream opens is JSON, not SSE
            const body = await resp.text().catch(() => '');
            try { error = JSON.parse(body); } catch { error = { message: body.slice(0, 500) }; }
        }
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
                const raw = block.match(/^data: (.*)$/m)?.[1];
                let data = null;
                try { data = JSON.parse(raw); } catch { /* not JSON */ }
                const ms = Date.now() - t0;
                if (ev === 'chunk') {
                    if (typeof data?.text === 'string') text += data.text;
                    if (typeof data?.reasoning === 'string') reasoning += data.reasoning;
                    const kind = data?.text ? 'text' : data?.reasoning ? 'reasoning' : 'heartbeat';
                    if (kind !== 'heartbeat' || !events.length || events.at(-1).kind !== 'heartbeat') events.push({ ms, kind });
                    else events.at(-1).count = (events.at(-1).count || 1) + 1;
                } else if (ev === 'done') { done = data; events.push({ ms, kind: 'done' }); }
                else if (ev === 'error') { error = data; events.push({ ms, kind: 'error' }); }
            }
        }
    } catch (err) {
        error = { kind: err?.name === 'AbortError' ? 'cap' : 'network', message: String(err?.message || err) };
    } finally {
        clearTimeout(cap);
    }
    out.seconds = Math.round((Date.now() - t0) / 1000);
    out.events = events;
    out.reply = text;
    out.reasoning = reasoning;
    out.done = done;
    out.error = error;
    console.log(`\nwaited ${out.seconds}s; interaction id and queue notes: ${JSON.stringify(reasoning.slice(0, 300))}`);
    step('no error', !error, error ? { error } : undefined);
    if (done) {
        step('usage reports the Deferred tier', done.usage?.service_tier === 'deferred', { usage: done.usage });
        step('output stayed within the limit', (done.usage?.output_tokens ?? 0) <= MAX_TOKENS, { output_tokens: done.usage?.output_tokens });
        step('a reply arrived', !!text.trim() || done.finishReason === 'length', { reply: text, finishReason: done.finishReason });
    }
}

main().catch((err) => { step('the check ran', false, { error: String(err?.message || err) }); process.exitCode = 1; })
    .finally(() => { console.log(`\n${JSON.stringify(out, null, 2)}`); });
