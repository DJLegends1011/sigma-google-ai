# Google Gemini for Project Σ (AI Studio and Vertex AI)

**Use Google's Gemini and Gemma models in Project Σ, through Google AI Studio or Vertex AI.** It adds two connection kinds to **Settings > AI** that talk to Gemini's own API, so thinking, images and safety settings work properly.

> Beta. Made by a community member, not the Σ team.

## Connection kinds

- **Google AI Studio (Gemini API):** paste your AI Studio key (`AIza…`).
- **Google Vertex AI:** the API Key field takes any of these:
  - an **Express-mode API key**. No project needed.
  - an **access token** (`ya29.…`, for example from `gcloud auth print-access-token`). Set a project in **Settings > Extensions**. These tokens expire after about an hour.
  - a whole **credentials JSON** pasted in: a service-account key, or `application_default_credentials.json` from `gcloud auth application-default login`. The extension gets fresh access tokens from it by itself, and takes the project from the file unless you set one.
  - **Vertex AI location** in the extension's settings picks the region (`global` by default). A custom Base URL ending in `/publishers/google` overrides the address.

## What it does

- **Thinking.** The connection's **Reasoning effort** turns Gemini's thinking on, and the thought summary streams into Σ's **Thinking** fold. If a model doesn't offer the level you chose, it gets the next one up.
- **Images** in a message are sent to the model.
- **Samplers:** temperature, top P, top K, max output tokens, stop sequences, presence and frequency penalties, seed, and JSON mode.
- **Safety filters** are off by default. You can pick "block none" or Google's defaults instead. A blocked prompt shows as an error.
- **Braille JB spaces.** Some jailbreak prompts make Gemini write blank Braille characters (`⠀`) instead of spaces, which breaks word wrap and keyword triggers. The extension turns them back into spaces as the reply arrives: for Argon and Gemini 3+ models by default, or for all models, or never.
- **The conversation is reshaped the way Gemini wants it:** system messages go into Gemini's system instruction, back-to-back turns from the same side are merged, and the conversation starts and ends on a user turn. Gemma has no system instruction, so for Gemma the system prompt goes at the top of the first message.
- **Model list:** AI Studio shows the live list of models that can chat. Vertex shows a built-in Gemini list plus whatever your token can see.

## Install

1. In Σ, open **Settings > Extensions**, paste `https://github.com/DJLegends1011/sigma-google-ai` and press **Install**, or download the zip from [Releases](https://github.com/DJLegends1011/sigma-google-ai/releases) and use **Install from a File**.
2. Restart Σ (the connection kinds live in the server half), then switch **Google Gemini (AI Studio & Vertex AI)** on.
3. In **Settings > AI**, add a connection of kind **Google AI Studio (Gemini API)** or **Google Vertex AI**.

## What it reads, writes and sends

**It has a server half** (code that runs on the computer hosting Σ). That half makes the requests to Google.

- **Sends:** your prompts (the whole chat request Σ builds, images included) and your key or token go to Google: `generativelanguage.googleapis.com` for AI Studio, `aiplatform.googleapis.com` (or your region's `…-aiplatform.googleapis.com`) for Vertex. With a credentials JSON, it also asks `oauth2.googleapis.com` for access tokens. Nothing is sent anywhere else, and nothing is sent to the extension's author.
- **Writes:** nothing but its own settings. Your key, token or JSON is stored by Σ with the connection, like any other connection's key.
- **Reads:** the connection you set up and its own settings.

## Licence

GPL-3.0, see [LICENSE](LICENSE).
