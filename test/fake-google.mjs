// A stand-in for Google's endpoints the extension calls, over real HTTP: the Interactions API
// (create / get / stream / cancel / list), generateContent for the two older kinds, and an OAuth token
// endpoint. Shapes follow the Interactions reference's examples (Api-Revision 2026-05-20) and the
// deferred-tier page's REST samples; nothing here is a captured live answer (no billable call was made).
import http from 'node:http';

export const FINAL = {
    steps: [
        { type: 'thought', signature: 'sig', summary: [{ type: 'text', text: 'Weighing the scene.' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Ann slams the mug down.' }] },
    ],
    usage: {
        total_input_tokens: 120, total_cached_tokens: 100, total_output_tokens: 6,
        total_thought_tokens: 30, total_tool_use_tokens: 0, total_tokens: 156,
    },
};

export async function startFakeGoogle() {
    const log = [];
    const interactions = new Map();
    let seq = 0;
    let tokenSeq = 0;
    // what the next create does; a test sets it before its request
    const plan = { next: null };

    const send = (res, status, body, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
    };

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', async () => {
            const url = new URL(req.url, 'http://x');
            let body = null;
            try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
            const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body };
            log.push(entry);
            const p = url.pathname;

            if (p === '/token') return send(res, 200, { access_token: `tok-${++tokenSeq}`, expires_in: 60, token_type: 'Bearer' });

            // generateContent, for the AI Studio and standard Vertex kinds
            if (/:generateContent$/.test(p)) {
                return send(res, 200, {
                    candidates: [{ content: { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'Hello there.' }] }, finishReason: 'STOP' }],
                    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, cachedContentTokenCount: 4, totalTokenCount: 15, trafficType: 'ON_DEMAND' },
                });
            }
            if (/:streamGenerateContent$/.test(p)) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'lo.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 } })}\n\n`);
                return res.end();
            }

            const m = p.match(/\/interactions(?:\/([^/]+))?(\/cancel)?$/);
            if (!m) return send(res, 404, { error: { code: 'not_found', message: `no route ${p}` } });
            const [, id, cancel] = m;

            if (!id && req.method === 'GET') return send(res, 200, { interactions: [] });

            if (!id && req.method === 'POST') {
                const step = plan.next || {};
                if (step.createError) return send(res, step.createError.status, step.createError.body, step.createError.headers);
                if (step.createHang) { req.socket.destroy(); return; }
                if (step.createDelayMs) await new Promise(r => setTimeout(r, step.createDelayMs));
                // accepted, then the answer breaks off mid-body
                if (step.createBodyDrop) {
                    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' });
                    res.write('{"id":"v1_fake_cut","sta');
                    setTimeout(() => res.socket.destroy(), 10);
                    return;
                }
                const newId = `v1_fake_${++seq}`;
                const it = {
                    id: newId, polls: step.polls || ['queued', 'completed'], pollAt: 0, cancelled: false,
                    final: step.final || FINAL, finalStatus: step.finalStatus || 'completed', extra: step.extra || {},
                    stream: step.stream || null, getErrors: [...(step.getErrors || [])], body,
                    // what the stored interaction says its tier is (undefined: the field is left out)
                    recordTier: 'recordTier' in step ? step.recordTier : 'deferred',
                    recordId: step.recordId || null,
                };
                interactions.set(newId, it);
                const tier = 'tier' in step ? step.tier : body?.service_tier;
                return send(res, 200, { id: newId, model: body?.model, status: 'queued', ...(tier !== undefined ? { service_tier: tier } : {}), steps: [] });
            }

            const it = interactions.get(id);
            if (!it) return send(res, 404, { error: { code: 'not_found', message: 'Interaction not found' } });

            if (cancel) {
                const st = statusOf(it);
                if (!['queued', 'in_progress'].includes(st)) return send(res, 409, { error: { code: 'aborted', message: 'already final' } });
                it.cancelled = true;
                return send(res, 200, { id, status: 'cancelled', service_tier: 'deferred' });
            }

            if (url.searchParams.get('stream') === 'true') {
                const s = it.stream || { events: [] };
                if (s.status && s.status !== 200) return send(res, s.status, { error: { code: 'invalid_request', message: 'stream not allowed' } });
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                // Google answers the headers at once; the events follow
                res.flushHeaders();
                const from = entry.query.last_event_id ? s.events.findIndex(e => e.event_id === entry.query.last_event_id) + 1 : 0;
                let n = 0;
                for (const ev of s.events.slice(from)) {
                    if (s.dropAfter != null && !entry.query.last_event_id && n >= s.dropAfter) { res.socket.destroy(); return; }
                    if (ev.waitMs) await new Promise(r => setTimeout(r, ev.waitMs));
                    if (res.destroyed) return;
                    await new Promise(r => res.write(`event: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`, r));
                    n++;
                }
                if (s.hang) return; // keep the connection open
                res.write('event: done\ndata: [DONE]\n\n');
                return res.end();
            }

            // a poll
            const err = it.getErrors.shift();
            if (err === 'drop') { req.socket.destroy(); return; }
            if (err) return send(res, err.status, err.body || { error: { message: 'poll failed' } });
            it.pollAt++;
            const st = statusOf(it);
            const final = !['queued', 'in_progress'].includes(st);
            return send(res, 200, {
                id: it.recordId || id, model: it.body?.model, status: st, ...(it.recordTier !== undefined ? { service_tier: it.recordTier } : {}),
                ...(final && st !== 'cancelled' && st !== 'failed' ? it.final : { steps: [] }),
                ...(final ? it.extra : {}),
            });
        });
    });

    function statusOf(it) {
        if (it.cancelled) return 'cancelled';
        const st = it.polls[Math.min(Math.max(it.pollAt - 1, 0), it.polls.length - 1)];
        return st === 'completed' ? it.finalStatus : st;
    }

    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        base,
        log,
        plan,
        interactions,
        creates: () => log.filter(e => e.method === 'POST' && /\/interactions$/.test(e.path)),
        cancels: () => log.filter(e => /\/cancel$/.test(e.path)),
        close: () => { server.closeAllConnections?.(); server.close(); },
    };
}
