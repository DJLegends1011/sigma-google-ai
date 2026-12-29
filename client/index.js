// Google Gemini client half: safety filters, the Vertex project / location and the Deferred tier's
// waiting rules in Settings > Extensions.

const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default {
    init(ctx) {
        ctx.ui.addSettingsSection((el) => {
            const safety = String(ctx.settings.get('safety') || 'off');
            const braille = String(ctx.settings.get('brailleSpaces') || 'argon');
            const project = String(ctx.settings.get('vertexProject') || '');
            const location = String(ctx.settings.get('vertexLocation') || 'global');
            const pollFirst = String(ctx.settings.get('deferredPollSeconds') ?? 5);
            const pollMax = String(ctx.settings.get('deferredPollMaxSeconds') ?? 30);
            const onStop = String(ctx.settings.get('deferredOnStop') || 'cancel');
            const notes = String(ctx.settings.get('deferredNotes') || 'on');
            const live = String(ctx.settings.get('deferredStream') || 'on');
            const opt = (value, current, label) => `<option value="${value}"${current === value ? ' selected' : ''}>${label}</option>`;

            el.innerHTML = `
                <div class="settings-row">
                    <label for="gai-safety">Safety filters</label>
                    <select id="gai-safety" class="cl-select-fluid" data-gai-set="safety">
                        <option value="off"${safety === 'off' ? ' selected' : ''}>Off (threshold OFF)</option>
                        <option value="none"${safety === 'none' ? ' selected' : ''}>Block none (threshold BLOCK_NONE)</option>
                        <option value="default"${safety === 'default' ? ' selected' : ''}>Google's defaults (send no safety settings)</option>
                    </select>
                    <span class="settings-hint">Harassment, hate speech, sexually explicit and dangerous content. A blocked reply ends with the <code>content_filter</code> reason.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-braille">Braille JB whitespace (<code>U+2800</code> → space)</label>
                    <select id="gai-braille" class="cl-select-fluid" data-gai-set="brailleSpaces">
                        <option value="argon"${braille === 'argon' ? ' selected' : ''}>Argon &amp; Gemini 3+ models only</option>
                        <option value="all"${braille === 'all' ? ' selected' : ''}>All Gemini models</option>
                        <option value="off"${braille === 'off' ? ' selected' : ''}>Off (keep raw U+2800)</option>
                    </select>
                    <span class="settings-hint">Converts Braille blank spaces (<code>⠀</code>) from ShieldGemma / Braille JB prompts back into normal spaces as replies arrive, so word-wrapping and keyword triggers work normally.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-project">Vertex AI project ID</label>
                    <input id="gai-project" class="glass-input" type="text" placeholder="my-gcp-project" value="${esc(project)}" data-gai-set="vertexProject">
                    <span class="settings-hint" style="overflow-wrap:anywhere;">Used with an access token or credentials JSON. Leave it blank to use the JSON's <code>project_id</code>. An express-mode API key needs no project.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-location">Vertex AI location</label>
                    <input id="gai-location" class="glass-input" type="text" placeholder="global" value="${esc(location)}" data-gai-set="vertexLocation">
                    <span class="settings-hint" style="overflow-wrap:anywhere;"><code>global</code> serves the newest models. A region such as <code>us-central1</code> or <code>europe-west4</code> keeps data in that region. The Deferred kind always uses <code>global</code>, the only place Google offers it.</span>
                </div>
                <div class="settings-group-title"><i class="fa-solid fa-hourglass-half"></i> Vertex AI Deferred</div>
                <div class="settings-row">
                    <label for="gai-poll-first">First check after (seconds)</label>
                    <input id="gai-poll-first" class="glass-input" type="number" min="1" max="60" step="1" value="${esc(pollFirst)}" data-gai-set="deferredPollSeconds" data-gai-number>
                    <span class="settings-hint">How soon Σ first asks Google whether a queued reply is ready. Each later check waits twice as long, up to the limit below.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-poll-max">Longest wait between checks (seconds)</label>
                    <input id="gai-poll-max" class="glass-input" type="number" min="1" max="60" step="1" value="${esc(pollMax)}" data-gai-set="deferredPollMaxSeconds" data-gai-number>
                    <span class="settings-hint">At most 60, so Σ never mistakes a long queue for a dead connection.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-on-stop">When you press Stop or close the tab</label>
                    <select id="gai-on-stop" class="cl-select-fluid" data-gai-set="deferredOnStop">
                        ${opt('cancel', onStop, 'Cancel the request at Google')}
                        ${opt('keep', onStop, 'Keep it running, and pick it up when the same request is sent again')}
                    </select>
                    <span class="settings-hint">A request cancelled while still queued is not billed. One cancelled while running is billed for what it already generated. A kept request is billed when it finishes, even if you never come back for it.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-notes">Queue status in the Thinking fold</label>
                    <select id="gai-notes" class="cl-select-fluid" data-gai-set="deferredNotes">
                        ${opt('on', notes, 'Show it')}
                        ${opt('off', notes, 'Hide it')}
                    </select>
                    <span class="settings-hint">A line saying the reply is queued, then running, so a long wait doesn't look stuck. It is kept with the reply's thinking.</span>
                </div>
                <div class="settings-row">
                    <label for="gai-live">Stream the reply once it starts</label>
                    <select id="gai-live" class="cl-select-fluid" data-gai-set="deferredStream">
                        ${opt('on', live, 'Yes')}
                        ${opt('off', live, 'No, show it when it is done')}
                    </select>
                    <span class="settings-hint">Google lets Σ watch a running Deferred reply as it is written. Either way it is billed at the Deferred rate.</span>
                </div>`;

            for (const input of el.querySelectorAll('[data-gai-set]')) {
                input.addEventListener('change', () => {
                    const value = input.value.trim();
                    if (!('gaiNumber' in input.dataset)) { ctx.settings.set(input.dataset.gaiSet, value); return; }
                    // a number out of range is kept within it, and the field shows what was kept
                    const n = Math.min(60, Math.max(1, Math.round(Number(value) || 0)));
                    input.value = String(n);
                    ctx.settings.set(input.dataset.gaiSet, n);
                });
            }
            for (const select of el.querySelectorAll('select')) ctx.CoreAPI.initCustomSelect?.(select);
        });
    },
};
