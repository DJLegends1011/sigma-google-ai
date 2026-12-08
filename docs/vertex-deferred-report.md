# Vertex AI Deferred tier for `google-ai`: compatibility report and design notes

Branch `feature/vertex-deferred`, released as `v1.1.0`. Sections 1-8 are the design as built; 9-12 are the live findings, which correct earlier expectations where they differ (live answers name no tier on create, Google skips `queued`, latency is the queue's). Written 2026-12-07 against Project Σ 1.5.0 (`a5b37f9`, extension API `'2.12'`) and Google's documentation as last updated 2026-12-03/05. Every Σ claim below names the file it comes from; every Google claim names the page. Anything not confirmed by a document or by running code is marked **unverified**.

Sources:

- **[DT]** Deferred tier page: `docs.cloud.google.com/gemini-enterprise-agent-platform/models/deferred-tier` (updated 2026-12-05)
- **[REF]** Interactions API reference: `…/reference/models/interactions-api` (updated 2026-12-03)
- **[DG]** Interactions API developer guide: `…/models/capabilities/interactions/developer-guide` (updated 2026-12-05)
- **[SDK]** `@google/genai` 3.7.0 (npm, 2026-12-07): `dist/genai.d.ts`, `dist/node/index.mjs`
- The Reddit thread in the brief (`r/SillyTavernAI/s/cEFJBhdCjw`) could not be read: the fetcher is refused by reddit.com. Nothing here relies on it.

## 1. Feasibility verdict

Feasible as a native connection kind, with two real constraints:

1. **Σ's non-streaming path has a 5-minute ceiling.** `chatTimeoutMs: 300000` in `server/llm/service.js` (DEFAULT_CFG, line 19) wraps every `adapter.chat`. Google targets 24 hours [DT]. Non-streaming callers (`/api/llm/chat`, `ctx.llm.chat` from other extensions) get the reply only when the queue is short; otherwise Σ aborts, and the extension cancels (or keeps, per setting) the request.
2. **Σ's streaming path has no ceiling, only an inactivity window.** `streamFirstMs: 300000` until the first event, then `streamIdleMs: 120000` between events (`service.js` lines 20-21, armed per event at lines 173-182). The adapter therefore sends an event at once and an empty event (`{}`) at least every 45 s while Google works. An empty event fits `LlmStreamEvent` (every field optional, `docs/extensions.d.ts` `LlmStreamEvent`); the chat route writes it as a `chunk` (`server/llm/reply-tail.js` `pipe`, lines 73-84) and the conversation page ignores a chunk with no `text`/`reasoning`/`done` (`app/modules/chats/index.js` ~5104-5115). The chat, Chat Assistant and Creator routes all stream through `chatStream`, so all three wait as long as Google takes. **Relying on `{}` resetting the idle clock is behaviour, not a documented promise**; if core ever filters empty events, long queues would time out after 120 s.

## 2. Phase 1 findings

| Question | Finding | Source |
|---|---|---|
| Does Σ's adapter architecture support long-running async generation? | Yes for streaming (inactivity window only, see §1); no for non-streaming (300 s ceiling). An adapter can run its own loop inside `chat`/`chatStream`. | `server/llm/service.js` 18-28, 130-211 |
| Timeouts | Non-stream 300 s total; stream 300 s to first event, 120 s between events; Test 15 s; Check 60 s. Retries: up to 2, stream only before its first event, only `retryable` errors. | `service.js` 18-28, 203, 215-226 |
| Cancellation | A Stop and a dropped tab look the same: the response's close aborts the generation signal. | `server/llm/reply-tail.js` 64-69, `server/lib/request-guard.js` `closeSignal` |
| Client disconnect / reconnect | Σ has no "re-attach to a running generation" door: a closed tab ends the route. The extension adds its own: a request identical to one still in flight joins it instead of queueing a second (see §4). | as above |
| Deferred auth | OAuth bearer (ADC / gcloud token) on `POST /v1/projects/{p}/locations/global/interactions` [DT]. Express-mode API key via `x-goog-api-key` [DG]; DG's REST sample keeps the project path, while the SDK with a key and no project posts to `https://aiplatform.googleapis.com/v1beta1/interactions` [SDK `ApiClient` ctor, `getGoogleGenAIAPIVersion`]. **Whether Express keys are accepted for `service_tier: deferred` is not stated anywhere: unverified.** | [DT], [DG], [SDK] |
| Endpoint | `global` only; a regional or `us`/`eu` endpoint answers 400 [DT "Supported models and locations"]. | [DT] |
| Required flags | `service_tier: "deferred"`, `background: true`, `store: true`; omit `stream` on create [DT "Create a deferred model call"]. `store=false` answers 400 [DT "Security and compliance controls"]. | [DT] |
| Models | gemini-4-neon/-hydrogen/-carbon/-argon, gemini-3.8/3.7/3.6/3.5-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite, gemini-3.1-pro-preview; Cyber variants by allowlist. | [DT] |
| Thinking | `generation_config.thinking_level` (minimal/low/medium/high) and `thinking_summaries` (auto/none) [REF]. Thought summaries arrive as `thought` steps (`summary: TextContent[]`) and `step.delta` of type `thought_summary` [REF], [SDK `ThoughtStep`, `ThoughtSummaryDelta`]. No token budget (Gemini 2.x style) exists here. | [REF], [SDK] |
| Sampling | temperature, top_p, seed, stop_sequences, max_output_tokens [REF]. **No top_k, presence or frequency penalty** in the Interactions `generation_config` [REF], [SDK `GenerationConfig_2`]. | [REF], [SDK] |
| JSON mode | Vertex [REF]'s `response_format` lists only a video format; the SDK has `TextResponseFormat_2` (`mime_type`, `schema`). Not claimed (`capabilities.json: false`). | [REF], [SDK] |
| Safety settings | Absent from [REF]; present as `safety_settings: [{ type, threshold }]` on create in [SDK]. Sent when the extension's Safety setting asks for it; **effect on Vertex unverified.** | [REF], [SDK] |
| Context caching | Implicit caching only; discounts stack with the deferred discount; cached prefixes may expire during long queue waits [DT "Chain multi-turn", "Pricing"]. No explicit `cached_content` field in [REF]. Usage reports `total_cached_tokens`. | [DT], [REF] |
| Streaming | Only once `in_progress`: `GET …/interactions/{id}?stream=true`, resumable with `last_event_id` [DT "Optional: Stream output"], [REF "Retrieving an interaction"]. `interaction.completed` carries the interaction "with empty outputs" [REF `InteractionCompletedEvent`], so text comes from deltas or a final poll. | [DT], [REF] |
| Statuses | `queued`, `in_progress` (not final); `completed`, `incomplete`, `requires_action`, `requires_continuation`, `failed`, `cancelled` (final). No `expired` status: a turn past 24 h is `failed` [DT status table]. The SDK also knows `budget_exceeded` and `idle` [SDK `InteractionStatus_2`], undocumented for Vertex. | [DT], [SDK] |
| Cancel | `POST …/interactions/{id}/cancel`; only `queued`/`in_progress`, else 409 [DT]. Queued cancel is not billed; in-progress cancel bills started calls [DT "Pricing"]. | [DT] |
| Feature parity with generateContent | No: no top_k/penalties, no documented JSON mode or safety settings on Vertex, no thinking budget, global-only, mandatory 7-day storage, no CMEK/data residency [DT "Security"]. | [DT], [REF] |

## 3. What was built

- **`server/deferred.js`** (new): request building (`toInteraction`, `deferredBody`, `deferredParams`, `thinkingLevel`), answer reading (`readOutput`, `deferredUsage`, `failureText`) and the runner (`createDeferredRunner`): create → poll with doubling back-off → stream once running → settle; cancel; the in-flight registry.
- **`server/index.js`**: third kind `vertex-deferred` ("Google Vertex AI (Deferred)") reusing `vertexAuth`/`mintToken` (credentials JSON, refresh), `toContents` (conversation shaping, Gemma handling, picture parts), `translateParams`, the Braille clean-up and the error kit. The two existing kinds gain widened usage only.
- **`client/index.js`**: a "Vertex AI Deferred" settings group (first poll, longest poll, Stop behaviour, queue notes, live streaming).
- **`manifest.json`**: version 1.1.0, five new settings with defaults.
- **Tests**: `test/google-ai.test.mjs` (29 tests, fake Google over HTTP, Σ's real kit modules) and `test/e2e.test.mjs` (7 tests, a real headless Σ via `tools/extension-kit` `startSigma`, plus `lintExtension`). `npm test` runs both.

### States

| Google status | What Σ gets |
|---|---|
| (create) | `{}` at once; a Thinking-fold line "queued at Google (interaction id)" when notes are on |
| `queued` | polls at the first interval, doubling to the longest; `{}` after each poll |
| `in_progress` | "running" line; live `thought_summary` → reasoning and `text` → text deltas over SSE, `{}` every 45 s of silence; falls back to polling if the stream is refused, drops three times, or stays open with no event for 10 minutes |
| `completed` | remaining text/reasoning (never what already streamed), `done` with `finishReason: 'stop'` and usage |
| `incomplete`, `requires_continuation` | the partial text, `finishReason: 'length'` (continuation is not requested: it would bill another turn) |
| `failed` | error with Google's `errors[]`/`error` message, "(a failed turn is not billed)" [DT "Pricing"] |
| `cancelled` (not by us) | error |
| `requires_action`, unknown | error (no tools are declared, so a tool step is unexpected) |
| poll 404 | error: deleted or past 7-day retention |

## 4. Architectural decisions

1. **Never another tier.** Every create body sets `service_tier: 'deferred'`, `background: true`, `store: true` (`deferredBody`). The create answer must echo `service_tier: "deferred"` ([DT] shows it does); anything else, including a missing field, cancels the turn while it is still queued (free) and fails the reply. There is no code path from this kind to `generateContent`. Google separately guarantees no spill-over [DT "No fallback to standard rates"]. *Risk:* if Google stops echoing `service_tier` on create, every request fails loudly until the check is relaxed; that is the intended direction of failure.
2. **Duplicate prevention.** A request is fingerprinted: SHA-256 of connection id + scope + collection URL + exact body. The scope is the account (a hash of its library file's path, which the `llm.request` filter reads from `facts.db.name`) and the credential's identity, which a token refresh leaves the same: a credentials JSON's `client_email` (or `client_id`) and project, an Express key's hash, and for a pasted `ya29.` token nothing, because its project is in the collection URL and a token pasted afresh mid-wait must still pick up the queued turn. See §8. While a turn for that fingerprint is in flight (or kept after a Stop), an identical request joins it. The registry entry exists before the create is answered, so two simultaneous identical requests make one create. A finished turn leaves the registry once delivered, so a deliberate Regenerate of the same prompt queues a new turn.
3. **No automatic resend of an ambiguous create.** A create that fails on the network, times out (60 s), or is answered 408 or 5xx is a non-retryable error saying it may or may not have been queued, so Σ's own retry (`service.js` 147-149, 203) never re-sends it. A 429 stays retryable (a rate-limited create was not accepted).
4. **Stop.** The create always runs to its answer (its own 60 s signal), so a Stop pressed during it still yields an id to cancel. On abort, policy `cancel` (default) cancels at Google unless another identical request is still attached; policy `keep` leaves it running for a later identical request. Polling errors (auth, network after 5 tries) do **not** cancel: the message says the turn is still at Google and that sending the same request picks it up.
5. **Auth refresh.** Every create/poll/stream/cancel call resolves credentials afresh (`vertexAuth` → `mintToken`, cached until a minute before expiry), so a credentials JSON keeps working through a multi-hour wait (tested: each poll carried a new token). A pasted `ya29.` token cannot be refreshed; after ~1 h the poll fails with an auth error, without cancelling.
6. **Test and Check.** Σ's Test is a real 1-token call with a 15 s ceiling (`service.js` `testProfile`, 215-226). For this kind an `llm.request` filter marks `purpose: 'test'` requests (one key, a STOPGAP that relies on the request object reaching the adapter unchanged); the adapter then answers Test with a free `GET …/interactions?page_size=1` and refuses Check with a reason instead of queueing billable calls.
7. **Location.** Forced to `global` regardless of the Vertex location setting [DT]. A custom Base URL is used as the collection root (`…/locations/global` level) for proxies and tests.
8. **Full history each turn, no `previous_interaction_id` chaining.** Σ edits, swipes and branches history freely; chaining would tie a chat to Google-side state that expires in 7 days. Implicit caching still applies to the repeated prefix.

## 5. Phase 3: usage for a future Prompt Ledger

Σ stores whatever usage object the adapter returns, unfiltered, on the message (`server/db/chats-store.js` `setUsage`, ~830-835) and in `swipe_info[i].extra` per alternate (`GENERATION_KEYS`, ~506). Its UI reads only `completion_tokens` (the meta chip, `app/modules/chats/index.js` ~3844) and `total_tokens` (session total, ~3283-3287). So extra keys are backward compatible.

All three kinds now return:

| Key | Deferred kind (Interactions `usage`) | AI Studio / Vertex (`usageMetadata`) |
|---|---|---|
| `prompt_tokens` (unchanged) | `total_input_tokens` | `promptTokenCount` |
| `completion_tokens` (unchanged, includes thinking) | `total_output_tokens + total_thought_tokens` | `candidatesTokenCount + thoughtsTokenCount` |
| `total_tokens` (unchanged) | `total_tokens` | `totalTokenCount` |
| `input_tokens` | `total_input_tokens` | `promptTokenCount` |
| `output_tokens` (excludes thinking) | `total_output_tokens` | `candidatesTokenCount` |
| `cached_input_tokens` | `total_cached_tokens` | `cachedContentTokenCount` |
| `thinking_tokens` | `total_thought_tokens` | `thoughtsTokenCount` |
| `tool_use_tokens` | `total_tool_use_tokens` (only when non-zero) | — |
| `service_tier` | the interaction's `service_tier` (`deferred`) | from Vertex `trafficType` (`ON_DEMAND`→`standard`, `…_PRIORITY`→`priority`, `…_FLEX`→`flex`, `…_OFFPEAK`→`offpeak`, `PROVISIONED_THROUGHPUT`→`provisioned`) when present |
| `traffic_type` | — | raw `trafficType` when present |

Limitations a Prompt Ledger must know:

- **Cached tokens are part of input**, as both APIs describe them ("the cached part of the prompt" [REF `Usage`]). Billable fresh input = `input_tokens - cached_input_tokens`.
- **`trafficType` is optional** ("Output only" in [SDK] `usageMetadata`); whether AI Studio fills it is not verified. A reply without it carries no `service_tier`, and a ledger should read that as "not reported", not "standard".
- **Prices are not in the usage.** The 50% discount and the cached-token rate stack [DT "Discount stacking"]; a ledger needs its own price table per model and tier.
- **Cancelled-while-running turns are billed but leave no reply**, so Σ stores no usage for them (the route stores nothing without text). Failed turns are not billed [DT].
- **Usage of a non-stream call** goes only to the caller (`ctx.llm.chat` answer), never to a message.
- Chat-level aggregation would need either core to sum `extra.usage` or an extension reading chats through `ctx.stores.chats`; Σ has no usage event to subscribe to.

## 6. Validation done

- `node --test test/google-ai.test.mjs`: 30/30 pass (29 at the first commit, three consecutive runs). Covers: body flags and mapping; thinking levels; usage; output parsing; non-stream poll back-off and cap; streaming with notes and deltas without duplication; stream refused → poll; dropped stream resumed via `last_event_id`; heartbeats during a silent stream; Stop while queued, while running, and during create → cancel; `keep` → no cancel and a later identical request joins; concurrent identical requests → one create; a Stop not cancelling a turn another request waits on; tier not confirmed (`standard`, missing) → cancel + error; `failed` (both error shapes), `requires_action`, unknown, `incomplete`, `requires_continuation`, cancelled elsewhere, 404; poll network retries and the no-cancel failure; create network failure non-retryable, 429 retryable with Retry-After, 400 hint; three kinds registered; global endpoint despite a regional setting; express key header and both URL forms; credentials-JSON token refresh across polls; Test/Check queue nothing; model list; Braille clean-up; AI Studio and Vertex regression with widened usage; an audit that every deferred create in the run carried the deferred flags and no deferred call hit `generateContent`.
- `node --test test/e2e.test.mjs`: 7/7 pass, two consecutive runs, in a real headless Σ 1.5.0: kit lint clean; kinds listed; connection saved; Test passes with no create; a chat generate streams, stores text, reasoning and the widened usage on the message; Stop mid-queue cancels at Google; `/api/llm/chat` (non-stream service path) returns content and usage; a failed turn reaches the chat as an error and stores nothing.
- `check-native-ui.mjs`: 0 problems.
- **No live call to Google was made** (billable; needs your approval). The fake's shapes come from the documents above, not from captured answers.

## 7. Remaining issues and what a live test should settle

1. **Express-mode keys with the Deferred tier** (still unverified; OAuth via a gcloud `authorized_user` JSON is proven live, §9-12). Live test: one tiny request with an Express key, with and without a project set.
2. **Safety settings on Vertex Interactions** (unverified). Live test: does a create with `safety_settings` answer 200, and does `off` change refusals?
3. **`service_tier` echo on create** (documented, not observed). If absent live, decision 1 needs revisiting with you, not silently relaxed.
4. **`Api-Revision: 2026-05-20`** is pinned because [REF]'s examples send it and its shapes are what the parser reads; [DT]'s samples send none. A live answer confirms both shapes match.
5. **A cancel that fails is only logged** (for example a pasted `ya29.` token that expired during the wait): Σ has already closed the reply by then, so the user isn't told, and a turn already running is billed. Use a credentials JSON for long waits.
6. **Restart recovery is lazy** (§8): a leftover is cancelled (under Stop = cancel) only when its connection is next used, because the extension holds no credentials of its own to cancel with at boot. Until then it runs and may be billed. A connection deleted before that leaves its leftovers to finish at Google; they drop from the list after 7 days.
7. **Heartbeat reliance** on undocumented empty-event behaviour (§1). Worth a request to Reaper for a documented keep-alive or a per-adapter timeout override, using the `sigma-reaper-requests` template.
8. **Non-streaming callers** time out at 5 min (Σ's ceiling, not ours). An extension that needs deferred batch work would want a job-style door (`ctx.jobs`) rather than `ctx.llm.chat`.
9. **Model context sizes** are not on the Deferred page, so the model list carries none.
10. **`paramTable` is not shown to the UI** (`server/llm/registry.js` `listKinds`, 20-29 sends `capabilities` only), so the connection editor still offers Top K etc. for this kind; they are dropped with a debug line (`server/llm/params.js` `translateParams`).

## 8. Restart recovery and duplicate isolation (added after the first review)

### Restart recovery

Σ gives an adapter no request object and no account handle, and keeps no generation running across a restart: the page's stream ends and the route's signal aborts. What the extension can do, and does:

- **Where:** `ctx.files.shared()` (`extensions/installed/.data/google-ai/deferred-inflight.json`), written whole on every change (`FileFolder.write`: temp file + rename). Each entry: `key` (the fingerprint hash), `id` (Google's interaction id), `scope` (account hash + credential identity), `profileId`, `model`, `created`, `status`. No prompt, reply or credential (tested: the e2e test reads the real file).
- **Why not a per-library `x_google_ai_` table:** it would be per account (better), but LAN Sync copies declared `x_` tables (`lan-sync/server/manifest.js` 100-129) to the phone, whose Σ shares the connection ids and could cancel or join the PC's turns. The guide asks extensions to avoid account data in `shared()` (`docs/guide.html` 1833); the file holds only ids and hashes, and each entry is tied to its account by the scope, so one account's entry can never be joined or cancelled from another.
- **On boot** the list is loaded as restored entries. An identical request (same account, connection, credential identity, project and body) joins its entry, which a Regenerate of the same message after a restart is. Under Stop = cancel, the first request on a connection cancels that connection's other restored entries in the same scope, since the restart dropped their page just as a closed tab would; under Stop = keep they stay joinable for 7 days.
- **Not possible without core changes:** cancelling at boot (no credentials until a request brings the connection), or resuming the reply into the chat on its own (Σ has no door for an adapter to write a reply nobody asked for). A future core door for long-running generations would make this proper.

### Duplicate isolation, verified

| Case | Before this change | Now | Test |
|---|---|---|---|
| Two accounts, same connection id (a backup restored into a second account), same prompt | **shared one turn** | separate | `isolation: … two accounts` |
| Two projects via settings (token or JSON) | separate (project in URL) | separate | `isolation: two Google Cloud projects …` |
| Two Express keys, no project set (one address for every key) | **shared one turn** | separate | same test |
| Two service accounts, same project | **shared one turn** | separate | `isolation: two service accounts …` |
| Same account, project and token re-pasted | joined | joined (intended) | same test |
| Two connections (different UUIDs) | separate | separate | existing tests |

The three cases marked shared failed on the merged pre-change code (`a1522bf`) and pass now. Account isolation depends on the `llm.request` filter seeing `facts.db` with its `name` (better-sqlite3's file path; `server/db/database.js` `openDb`), the same undocumented route as the Test probe mark.

## 9. First live request (2026-12-07): the 502, diagnosed without another billable call

**What happened.** Two interactions were created on the `Vertex test` connection: one from a chat (gemini-4-argon) and one from `test/live-check.mjs` (gemini-3.5-flash-lite). Both reached Google and were accepted. Each create answer was rejected by the tier check, Σ answered 502, and Σ logged nothing (its error handler does not log an `LlmError`, `server/index.js` 317). The only console lines were `[google-ai] deferred: cancelled <id>` (read from the console window's buffer).

**Google's own record of both, read back with a free GET** (`test/diagnose.mjs`, with and without `Api-Revision: 2026-05-20`, same answer):

| Interaction | Model | Status | `service_tier` | Usage |
|---|---|---|---|---|
| `ChA0OTVj…` (chat) | gemini-4-argon | cancelled (while pending, so not billed [DT "Pricing"]) | `deferred` | `{}` |
| `ChBmNmM4…` (live-check) | gemini-3.5-flash-lite | **completed**, reply "ok" | `deferred` | 7 in, 1 out, 8 total (billed at the Deferred rate) |

So the requests were Deferred all along, and the tier check rejected a valid answer. The create answer named no `service_tier` (or named it in a form the old check didn't read), although [DT]'s sample create answer shows `"service_tier": "deferred"`. The second turn finished within about 2 s, before the cancel landed; the old code then logged a 409 ("already final") as `cancelled`.

**Verified against the docs.** Endpoint `POST https://aiplatform.googleapis.com/v1/projects/{p}/locations/global/interactions`, OAuth bearer, body `model` + `input` + `service_tier: "deferred"` + `background: true` + `store: true` [DT "Create a deferred model call"], all as sent (`authorized_user` gcloud JSON with `quota_project_id`, so `x-goog-user-project` is sent too). [DT]'s samples send no `Api-Revision`; [REF]'s send `2026-05-20`. The GET answers are the same either way, so the revision is not the cause. Interaction ids live are `ChA…`, not the `v1_…` of every doc sample: another sign the live answer shape differs from the docs.

**Express-mode keys.** [DT] documents only gcloud credentials and ADC; it never mentions API keys. [DG] supports Express keys for the Interactions API in general. Whether they work with `service_tier: "deferred"` remains unverified. OAuth (a gcloud `authorized_user` JSON) is now proven to work: Google accepted it, stored the turns as `deferred` and completed one. Switching credentials would not have changed this failure.

**Fix (Deferred-only guarantee kept).** The create body is unchanged. The create answer is accepted when it names `deferred` (also the proto spelling `SERVICE_TIER_DEFERRED`, and `serviceTier`). An answer naming any other tier is cancelled and refused as before. An answer naming no tier is checked against Google's stored interaction with a GET (free): run only if that says `deferred`; otherwise, or if the read fails, cancel and refuse, never resend. Tested: `never another tier …` (5 refusal cases) and `the live case …`.

**Diagnostic logging added** (Σ console, prefix `[google-ai] deferred:`): every create answer (HTTP status, and id / status / tier as named / model / field names, no text) or error body (status + 500 chars); the stored record when the tier was left out; poll errors with status and body; every state change (`queued -> in_progress -> completed`); every failure with its message (since Σ logs none); and cancels told apart (`cancelled`, `already finished (409)`, other status). Credentials are scrubbed from every line (`redactText`: `ya29.`, `AIza…`, `AQ.…`, `key=`, `Bearer`, PEM blocks), and prompt or reply text is never logged. Tested: `diagnostic log: …`, `a cancel answered 409 …`.

## 10. Live runs through Σ's chat route (2026-12-07, approved, one request each, no retry)

| | gemini-3.5-flash-lite | gemini-4-argon |
|---|---|---|
| Thinking | minimal | medium |
| Output cap sent | 32 | 256 (the script capped `--max-tokens` at 256; fixed to 8192) |
| Tier (Google's stored record) | `deferred` | `deferred` |
| Create answer fields | `id, model, object, status` (no tier) | same |
| Status seen | `in_progress` at once, then `completed` | same |
| Total latency | 2.84 s | 398.8 s (6 min 39 s) |
| First text | 2.2 s | 398.2 s |
| Tokens (in / out / thinking / cached) | 543 / 2 / 0 / 0 | 584 / 5 / not reported / 0 |
| Reply in chat | "Okay." | "ok" |

Findings:
- **Google skips `queued`** for these requests: the create answers `in_progress`, and any wait for capacity happens inside `in_progress` (Argon's 6.6 minutes with a 5-token reply and no thought tokens reported). A queue/generation split cannot be read from Google's statuses; only first-text time and total are meaningful.
- **No thought summaries**, although `thinking_summaries: "auto"` is sent: the `thought` step carries only a `signature`, for both models, and Argon reports no `total_thought_tokens`. The Thinking fold shows only the extension's status lines.
- **The SSE stream stayed silent** during Argon's wait (9 heartbeats kept Σ's connection alive); the text arrived at the end.

## 11. Context and what it means for roleplay

**How this work was directed.** Several of the task briefs in this branch (the original spec, the investigation and verification checklists) were drafted by a second LLM the user was discussing the Deferred tier with, then passed on as user messages. Every billable request was still approved by the user directly. The engineering decisions and findings above stand on their own evidence (code, tests, Google's docs and live answers), not on who wrote the brief.

**The actual goal** is to use the Deferred tier's 50% discount for roleplay chats in Σ. What the live runs say about that:

- **It works in a normal chat.** Replies stream into the chat, are stored with their usage, and Stop cancels them. No special workflow is needed.
- **Latency is the queue's, not the model's** (updated by §12): Argon took 6 min 39 s in §10 and 10 s in §12; Neon took 11 minutes for three words. Google promises only 95% within 24 hours. Plan for anything from seconds to many minutes per reply, which suits send-a-turn-and-come-back RP.
- **Thinking visibility** (updated by §12): Neon and 3.8 Flash stream thought summaries; Argon, Carbon and Hydrogen did no thinking at low effort, so showed none; higher efforts are untested.
- **Swipes and regenerates are separate billed requests** at the Deferred rate. A regenerate of the same unchanged prompt while the first is still running joins it instead of paying twice.
- **Cost:** half the Standard rate for input, output and thinking. Implicit caching stacks with it, but a long queue wait can let the cached prefix expire, so long chats may see less caching than on Standard.

## 12. Five-model benchmark (2026-12-08, approved, one request each, run in parallel, no retry)

Same prompt (a short RP opener), low thinking, 512 output tokens, the throwaway "Deferred Test" card. Each ran on a temporary copy of the `Vertex test` connection, deleted afterwards. The card says the character "answers in one short word", so every reply was one word: **this measured latency, tokens and thinking visibility, not RP quality.**

| Model | Total | First text | In / out / thinking | Tier | Thought summary shown |
|---|---|---|---|---|---|
| gemini-4-argon | 10.0 s | 7.0 s | 600 / 6 / 0 | deferred | no |
| gemini-4-hydrogen | 11.3 s | 2.4 s | 603 / 3 / 0 | deferred | no |
| gemini-3.8-flash | 67.0 s | 60.4 s | 559 / 2 / 201 | deferred | **yes** |
| gemini-4-carbon | 336.6 s | 332.9 s | 600 / 6 / 0 | deferred | no |
| gemini-4-neon | 682.8 s | 682.3 s | 603 / 3 / 227 | deferred | **yes** |

- **Latency is the queue, not the model.** Argon took 6 min 39 s in §10 and 10 s here; a 3-word Neon reply took 11 minutes. One sample per model says nothing about a model's speed on this tier.
- **Thought summaries do come through** for Neon and 3.8 Flash (they streamed into the Thinking fold). Argon, Carbon and Hydrogen reported no thinking tokens at low effort, so there was nothing to summarise; whether they summarise at higher effort is untested.

## 13. Status at merge (v1.1.0)

- **Proven live:** OAuth (gcloud JSON) credentials; create, tier confirmation from the stored record, streaming, completion and usage through Σ's chat route; six models (3.5 Flash-Lite, 3.8 Flash, 4 Argon, Carbon, Hydrogen, Neon), every turn confirmed `deferred` by Google; a 6.6- and an 11-minute wait held by heartbeats.
- **Proven with fakes only:** cancel while queued or running, restart recovery, duplicate joining and isolation, failure statuses, 404, network and 5xx handling (52 tests, of them 8 against a real headless Σ).
- **Open:** Express keys; safety settings' effect; thought summaries at higher efforts on Argon/Carbon/Hydrogen; a heartbeat-independent keep-alive (ask Reaper); the "running" note shows while Google may still be waiting for capacity, since Google's status does not tell the two apart.

