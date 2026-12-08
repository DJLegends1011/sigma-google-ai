# Google Gemini for Project Σ (AI Studio and Vertex AI)

**Use Google's Gemini and Gemma models in Project Σ, through Google AI Studio or Vertex AI.** It adds three connection kinds to **Settings > AI** that talk to Gemini's own API, so thinking, images and safety settings work properly. One of them is Vertex AI's **Deferred tier**: the same Gemini models at half price, in exchange for waiting in Google's queue.

> Beta. Made by a community member, not the Σ team.

## Connection kinds

- **Google AI Studio (Gemini API):** paste your AI Studio key (`AIza…`).
- **Google Vertex AI:** the API Key field takes any of these:
  - an **Express-mode API key**. No project needed.
  - an **access token** (`ya29.…`, for example from `gcloud auth print-access-token`). Set a project in **Settings > Extensions**. These tokens expire after about an hour.
  - a whole **credentials JSON** pasted in: a service-account key, or `application_default_credentials.json` from `gcloud auth application-default login`. The extension gets fresh access tokens from it by itself, and takes the project from the file unless you set one.
  - **Vertex AI location** in the extension's settings picks the region (`global` by default). A custom Base URL ending in `/publishers/google` overrides the address.
- **Google Vertex AI (Deferred):** the same API Key field as Vertex AI, and the same project setting. See below.

## Vertex AI Deferred (half price, queued)

Google's [Deferred tier](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deferred-tier) bills input, output and thinking at **50% of the Standard rate**. In return, Google queues the request and works on it when it has capacity. Google aims to finish 95% of requests within **24 hours**, and gives no faster promise. Sometimes that's seconds or minutes; it can be hours.

- **What you see:** the reply waits in the chat. The Thinking fold says "queued", then "running" (you can hide these lines in settings). Once Google starts writing, the reply streams in as usual.
- **Stop:** by default, Stop (or closing the tab) cancels the request at Google. A request cancelled while still queued costs nothing; one cancelled while running is billed for what it already wrote. You can instead keep it running: sending the same request again (for example Regenerate on the same message) picks it up instead of paying twice.
- **No standard-price fallback.** Every request asks for the Deferred tier, and if Google's answer doesn't confirm it, the extension cancels the request before it runs and shows an error. Google itself states deferred requests never spill over to Standard rates.
- **Test** checks your key and project by reading your (empty) list of stored interactions, which costs nothing. **Check** (pictures) is skipped, because it would queue a billable request: every Deferred-tier model reads pictures, so set **Sees pictures** to Yes. Picking a model from the list does that for you.
- **Credentials:** an access token or credentials JSON plus a project (from the JSON or **Settings > Extensions**), or an Express-mode API key. The Deferred tier only exists on Google's `global` endpoint, so the **Vertex AI location** setting is ignored for this kind.
- **Models:** Gemini 4 Neon, Hydrogen, Carbon and Argon, Gemini 3.8/3.7/3.6/3.5 Flash, 3.5 and 3.1 Flash-Lite, and 3.1 Pro (preview), plus the allowlisted Cyber models. That's Google's list as of 2026-12-05.

What the Deferred kind can't do that the other two can:

- **Top K, presence and frequency penalties, and JSON mode** aren't sent. Google's Interactions API, which the Deferred tier uses, doesn't document them. Σ still shows those controls on the connection, but this kind leaves them out of the request.
- **Long waits outside the chat.** The chat, Chat Assistant and Creator streams wait as long as Google takes. Calls that don't stream (for example another extension calling `ctx.llm.chat`) are cut off by Σ after 5 minutes, and the request is then cancelled (or kept, per your setting).
- **Safety settings** are sent, but Google's Interactions reference for Vertex doesn't list them (only the SDK's types do), so whether "Off" takes effect there is not confirmed yet.
- **Restarting Σ while a request waits.** Σ remembers the request (a list of interaction ids in the extension's own data folder, with no prompt, reply or key in it). Sending the same request again after the restart picks it up instead of paying twice. With Stop set to cancel, a leftover that you don't send again is cancelled the next time you use that connection; until then it keeps running at Google and may be billed.

**For roleplay:** this tier is meant for saving money, not speed. How long a reply takes depends on Google's queue at that moment, not on the model: in testing (2026-12-07/08), the same Gemini 4 Argon took 6 minutes 39 seconds once and 10 seconds the next time, Hydrogen and Flash-Lite answered within seconds, and Neon took 11 minutes for three words. Expect anything from seconds to many minutes per reply, so it suits RP where you can send a turn and come back. Every swipe or regenerate is its own (half-price) request. Neon and 3.8 Flash showed their thought summaries in the Thinking fold; Argon, Carbon and Hydrogen did no thinking at low effort, so they showed none.

**Tested live:** with a gcloud credentials JSON (`application_default_credentials.json`). Express-mode API keys aren't covered by Google's Deferred-tier documentation and haven't been tried.

Settings for this kind (in **Settings > Extensions > Google Gemini**): how soon Σ first checks on a queued request and the longest wait between checks, what Stop does, whether queue status shows in the Thinking fold, and whether a running reply streams.

## What it does

- **Thinking.** The connection's **Reasoning effort** turns Gemini's thinking on, and the thought summary streams into Σ's **Thinking** fold. If a model doesn't offer the level you chose, it gets the next one up.
- **Images** in a message are sent to the model.
- **Samplers:** temperature, top P, top K, max output tokens, stop sequences, presence and frequency penalties, seed, and JSON mode.
- **Safety filters** are off by default. You can pick "block none" or Google's defaults instead. A blocked prompt shows as an error.
- **Braille JB spaces.** Some jailbreak prompts make Gemini write blank Braille characters (`⠀`) instead of spaces, which breaks word wrap and keyword triggers. The extension turns them back into spaces as the reply arrives: for Argon and Gemini 3+ models by default, or for all models, or never.
- **The conversation is reshaped the way Gemini wants it:** system messages go into Gemini's system instruction, back-to-back turns from the same side are merged, and the conversation starts and ends on a user turn. Gemma has no system instruction, so for Gemma the system prompt goes at the top of the first message.
- **Model list:** AI Studio shows the live list of models that can chat. Vertex shows a built-in Gemini list plus whatever your token can see. Vertex AI (Deferred) shows Google's list of Deferred-tier models.
- **Token usage** is stored with each reply: the usual prompt, completion and total counts, plus input, output, cached input and thinking tokens on their own, and the service tier when Google reports one (always `deferred` for the Deferred kind).

## Install

1. In Σ, open **Settings > Extensions**, paste `https://github.com/DJLegends1011/sigma-google-ai` and press **Install**, or download the zip from [Releases](https://github.com/DJLegends1011/sigma-google-ai/releases) and use **Install from a File**.
2. Restart Σ (the connection kinds live in the server half), then switch **Google Gemini (AI Studio & Vertex AI)** on.
3. In **Settings > AI**, add a connection of kind **Google AI Studio (Gemini API)**, **Google Vertex AI** or **Google Vertex AI (Deferred)**.

## What it reads, writes and sends

**It has a server half** (code that runs on the computer hosting Σ). That half makes the requests to Google.

- **Sends:** your prompts (the whole chat request Σ builds, images included) and your key or token go to Google: `generativelanguage.googleapis.com` for AI Studio, `aiplatform.googleapis.com` (or your region's `…-aiplatform.googleapis.com`) for Vertex, and `aiplatform.googleapis.com` for Vertex AI (Deferred). With a credentials JSON, it also asks `oauth2.googleapis.com` for access tokens. Nothing is sent anywhere else, and nothing is sent to the extension's author.
- **Writes:** its own settings, and while a Deferred request waits, a small list in its data folder (`extensions/installed/.data/google-ai/deferred-inflight.json`): each waiting request's Google interaction id, a hash identifying it, the connection's id, the model and the time. No prompt, reply or key. It empties as requests finish. Your key, token or JSON is stored by Σ with the connection, like any other connection's key. Deferred requests are stored by Google for 7 days, because the tier requires it (Google's rule, not the extension's).
- **Reads:** the connection you set up and its own settings.

## Tests

`npm test` runs the extension against a fake Google over HTTP (`test/fake-google.mjs`) and a throwaway Σ from `SIGMA_DIR` (default `D:/ProjectSigma-main`). Nothing reaches Google. Design notes and the Deferred tier's compatibility report: [docs/vertex-deferred-report.md](docs/vertex-deferred-report.md).

## Licence

GPL-3.0, see [LICENSE](LICENSE).
