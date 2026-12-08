// node test/diagnose.mjs "<connection name>" <interaction id> [<interaction id> ...]
// Read-only diagnosis of Deferred interactions with the connection's own credentials, outside Sigma:
// GETs each interaction (free) with the Api-Revision the extension sends and without one, and prints
// Google's HTTP status and the body with prompt/reply text replaced by its length. Never prints a key.
// Never creates an interaction. Reads the connection and settings from SIGMA_DIR's default library.
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const sigmaDir = [process.env.SIGMA_DIR, 'D:/ProjectSigma-main'].filter(Boolean).find(p => fs.existsSync(path.join(p, 'server/llm/errors.js')));
const imp = (rel) => import(pathToFileURL(path.join(sigmaDir, rel)).href);
const { default: Database } = await import(pathToFileURL(path.join(sigmaDir, 'node_modules/better-sqlite3/lib/index.js')).href);
const { LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody } = await imp('server/llm/errors.js');
const { parseSse } = await imp('server/llm/sse.js');
const { translateParams } = await imp('server/llm/params.js');
const { register, diagnostics } = await import('../server/index.js');

const [name, ...ids] = process.argv.slice(2);
if (!name || !ids.length) { console.error('usage: node test/diagnose.mjs "<connection name>" <interaction id> ...'); process.exit(2); }

const db = new Database(path.join(sigmaDir, 'data/default/library.db'), { readonly: true });
const profile = db.prepare('SELECT * FROM llm_profiles WHERE name = ? OR id = ?').get(name, name);
if (!profile) { console.error(`no connection named ${name}`); process.exit(2); }
if (profile.kind !== 'vertex-deferred') { console.error(`${name} is kind ${profile.kind}, not vertex-deferred`); process.exit(2); }

const setting = (_db, key) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(`ext:google-ai:${key}`);
    if (!row) return undefined;
    try { return JSON.parse(row.value); } catch { return row.value; }
};
const hooks = [];
register({}, {
    llm: { kit: { LlmError, classifyUpstream, boundedErrorText, networkError, readJsonBody, parseSse, translateParams }, registerAdapter: () => () => {} },
    hooks: { add: (n, fn) => hooks.push({ n, fn }) },
    setting,
});
// what Sigma's request filter would have seen, so settings resolve to this library
for (const h of hooks) if (h.n === 'llm.request') h.fn({ messages: [], params: {} }, { db, profileKind: profile.kind, profileId: profile.id, purpose: 'chat' });

for (const id of ids) {
    for (const [label, headers] of [['with Api-Revision (as the extension sends)', null], ['without Api-Revision (as the deferred-tier page sends)', { 'api-revision': null }]]) {
        const out = await diagnostics.runner.inspect(profile, id, { headers });
        console.log(`\n=== ${id} ${label} ===`);
        console.log(JSON.stringify(out, null, 2));
    }
}
