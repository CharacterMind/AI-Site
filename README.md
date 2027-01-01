# Character.Mind chat relay

Small Node 20 HTTP service that relays Character.Mind chat requests to free LLM providers and can synthesize speech through the Hugging Face Chatterbox Space, with Fish Audio as a slow fallback. API keys and tokens stay on the server in Render environment variables.

## Requirements

- Node.js 20 or newer
- `npm install` (needed for `@gradio/client` and `@msgpack/msgpack`)

## Run locally

```bash
npm install
export GROQ_API_KEY=your_groq_key
export HF_TOKEN=your_huggingface_read_token
export FISH_API_KEY=your_fish_audio_key
# optional fallbacks:
# export XAI_API_KEY=your_xai_key
# export GEMINI_API_KEY=your_gemini_key
npm start
```

The server listens on `0.0.0.0:$PORT` (default `10000`).

```bash
curl -s http://127.0.0.1:10000/healthz
curl -s http://127.0.0.1:10000/tts/health
```

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | no | Listen port. Defaults to `10000`. Render sets this automatically. |
| `GROQ_API_KEY` | no* | Groq API key. First provider in the fallback chain. |
| `XAI_API_KEY` | no* | xAI API key. Used if Groq is missing or fails. |
| `GEMINI_API_KEY` | no* | Gemini API key. Used if Groq and xAI are missing or fail. |
| `HF_TOKEN` | no** | Hugging Face read token used for Chatterbox TTS. Read on every request and trimmed. Never logged or returned. |
| `FISH_API_KEY` | no | Fish Audio API key for the slow TTS fallback. Read on every request and trimmed. Never logged or returned. |
| `FISH_BASE_URL` | no | Override Fish Audio origin (default `https://api.fish.audio`). Useful for local mocks. |
| `HF_QUOTA_COOLDOWN_MS` | no | How long to skip Hugging Face after a ZeroGPU quota error and go straight to Fish (default 6 hours). |
| `ALLOWED_ORIGINS` | no | Comma-separated origins allowed to call `POST /api/chat` and `POST /tts`. Default: `https://mira-chat-0601.apps.grok.bot`. |
| `DAILY_GLOBAL_LIMIT` | no | Max chat requests per UTC day across all clients. Default: `300`. Resets at UTC midnight. |
| `RELAY_TOKEN` | no | Optional shared secret. When set, `POST /api/chat` and `POST /tts` must send a matching `X-Relay-Token` header. Leave unset for the public web app. Intended for future server-to-server use. |
| `GROQ_BASE_URL` | no | Override Groq origin (default `https://api.groq.com`). Useful for local mocks. |
| `XAI_BASE_URL` | no | Override xAI origin (default `https://api.x.ai`). |
| `GEMINI_BASE_URL` | no | Override Gemini origin (default `https://generativelanguage.googleapis.com`). |

\*At least one chat provider key must be set or `POST /api/chat` returns `503` with `{ "code": "no_provider" }`.

\*\*`POST /tts` tries Hugging Face first. If that fails and `allow_slow` is not true, or `FISH_API_KEY` is unset, it returns `503` `{ "error": "tts_unavailable" }`.

Never commit real keys or tokens. Put them in Render env vars or a local untracked `.env` that you load yourself.

## Endpoints

### `GET /healthz`

Returns `200` with body `ok`. Used as the Render health check.

### `GET /tts/health`

Returns `200` `{ "configured": <hf>, "fish": <bool> }`. `configured` is true when `HF_TOKEN` is set after trimming. `fish` is true when `FISH_API_KEY` is set after trimming. No secrets.

### `POST /api/chat`

JSON body:

```json
{
  "systemPrompt": "You are Mira.",
  "messages": [
    { "role": "user", "content": "Hello" }
  ],
  "options": {
    "temperature": 0.8,
    "top_p": 0.95,
    "max_tokens": 600,
    "model": "openai/gpt-oss-120b",
    "reasoning_effort": "low"
  }
}
```

`systemPrompt` is required. `messages` is optional and defaults to `[]`. Each message `role` must be `user` or `assistant`. `options` is optional.

The request must include an `Origin` header whose value is in `ALLOWED_ORIGINS`. The Character.Mind Next.js app sends `Origin: https://mira-chat-0601.apps.grok.bot` on server-to-server calls. Missing or unknown origins are rejected; `Referer` is not accepted as a substitute.

Abuse caps applied before the provider call:

- Keep only the last 40 messages
- Truncate `systemPrompt` to 12,000 characters
- Truncate each message `content` to 4,000 characters
- Cap `max_tokens` at 800 even if `options.max_tokens` is higher

Success (`200`):

```json
{ "reply": "…", "provider": "groq", "model": "openai/gpt-oss-120b" }
```

Errors:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_request` | Invalid JSON, missing `systemPrompt`, or a bad message role |
| 401 | `unauthorized` | `RELAY_TOKEN` is set and `X-Relay-Token` is missing or does not match |
| 403 | `forbidden_origin` | `Origin` is missing or not in `ALLOWED_ORIGINS` |
| 413 | `payload_too_large` | Body larger than ~200KB |
| 429 | `rate_limited` | This IP exceeded 10 requests/minute, or every configured provider rate-limited |
| 429 | `daily_limit` | This IP exceeded 150 requests/day, or the global `DAILY_GLOBAL_LIMIT` was reached |
| 502 | `provider_error` | Providers failed for a reason other than rate limiting |
| 503 | `no_provider` | No provider API keys are configured |

### `POST /tts`

JSON body:

```json
{
  "text": "Hello from Poppy.",
  "ref_b64": "<base64 MP3 reference clip>",
  "ref_mime": "audio/mpeg",
  "allow_slow": false,
  "ref_text": "optional reference transcript override",
  "refs": [
    { "b64": "<base64 MP3>", "text": "exact transcript of that clip" }
  ]
}
```

- `text` must be 1-600 characters. Longer text is rejected with `400`.
- `ref_b64` is base64 of an MP3 clip, max 2 MB decoded.
- `ref_mime` must be `audio/mpeg`.
- `allow_slow` is an optional boolean and defaults to `false`.
- `ref_text` is an optional reference transcript. If omitted, the relay uses Poppy's hardcoded clip transcript.
- `refs` is an optional array of up to 4 `{ b64, text }` MP3 clips, 3 MB decoded total. When present, Fish uses one reference per item. Hugging Face still uses `ref_b64` only.
- `Origin` must be in `ALLOWED_ORIGINS` (`403` otherwise).
- JSON body limit for this route is about 5 MB.
- Per-IP limit: 20 requests/minute.

The relay calls Hugging Face Space `ResembleAI/Chatterbox`, endpoint `/generate_tts_audio`, with:

- `text_input`
- `audio_prompt_path_input` (the uploaded reference clip)
- `exaggeration_input`: `0.5`
- `temperature_input`: `0.8`
- `seed_num_input`: `0`
- `cfgw_input`: `0.5`
- `vad_trim_input`: `false`

The Space itself truncates synthesis text to 300 characters.

The relay tries Hugging Face first (50s timeout). If that fails and `allow_slow` is `true` and `FISH_API_KEY` is set, it calls Fish Audio as a slow fallback:

- `POST https://api.fish.audio/v1/tts`
- Headers: `Authorization: Bearer <key>`, `model: s3-pro-free`, `Content-Type: application/msgpack`
- Body: msgpack `{ text, format: "mp3", references: [...] }`. Without `refs`, this is one entry from `ref_b64` plus `ref_text` or the Poppy transcript. With `refs`, there is one entry per item.
- Chatterbox currently has no reference-transcript argument, so `ref_text` is used on the Fish path. If the Space later adds that field, the relay will pass it through.
- Timeout: 110s

Success (`200`): raw audio bytes. Hugging Face typically returns `audio/wav` with `X-TTS-Provider: hf`. Fish returns `audio/mpeg` with `X-TTS-Provider: fish`.

On quota, timeout, or provider errors: `503` `{ "error": "tts_unavailable", "detail": "short reason without secrets" }`. The app falls back to the browser voice on any non-200.

### CORS

The service echoes `Access-Control-Allow-Origin` only when the request `Origin` is in `ALLOWED_ORIGINS`. Preflight `OPTIONS` allows `POST` and the `Content-Type` and `X-Relay-Token` headers. Successful TTS responses also expose `X-TTS-Provider` through `Access-Control-Expose-Headers`.

`POST /api/chat` and `POST /tts` also require that same allowed `Origin`. CORS alone is not enough: a missing or disallowed origin gets `403` `{ "code": "forbidden_origin" }`.

### Rate limit

`POST /api/chat` is limited per IP to 10 requests per minute and 150 requests per UTC day. A global cap of `DAILY_GLOBAL_LIMIT` (default 300) also applies and resets at UTC midnight. `POST /tts` is limited per IP to 20 requests per minute. The first `x-forwarded-for` entry is used when present.

These counters live in process memory, so a restart clears them.

### Optional relay token

If `RELAY_TOKEN` is set, chat and TTS requests must include `X-Relay-Token` with the same value. Comparison is constant-time. If the env var is unset, the token check is skipped. This is reserved for future server-to-server callers; the public Character.Mind web app does not need it today.

## Provider fallback

1. **Groq** — `https://api.groq.com/openai/v1/chat/completions`, default model `openai/gpt-oss-120b`, `reasoning_effort` `low`, `include_reasoning` false. Reasoning text is stripped from the reply. Defaults: temperature `0.8`, top_p `0.95`, max_tokens `600`. If Groq reports `model_not_found` or a decommissioned/404 model, the relay lists `/openai/v1/models`, prefers `openai/gpt-oss-120b`, then `openai/gpt-oss-20b`, then any chat model, and retries once.
2. **xAI** — `https://api.x.ai/v1/chat/completions`, default model `grok-4.20-non-reasoning`.
3. **Gemini** — `generateContent` with `systemInstruction`, default model `gemini-2.5-flash`.

Providers without keys are skipped.

## Render settings

Create a **Web Service** from this repository.

| Setting | Value |
| --- | --- |
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Health Check Path | `/healthz` |
| Instance | Free or Starter is enough for this relay |

Environment variables to set in the Render dashboard (do not put them in the repo):

- `GROQ_API_KEY`
- `XAI_API_KEY` (optional fallback)
- `GEMINI_API_KEY` (optional fallback)
- `HF_TOKEN` (Hugging Face read token for Chatterbox TTS)
- `FISH_API_KEY` (Fish Audio key for the slow TTS fallback)
- `ALLOWED_ORIGINS=https://mira-chat-0601.apps.grok.bot` if it is not already set
- `DAILY_GLOBAL_LIMIT` if you want a daily chat cap other than 300
- `RELAY_TOKEN` only if you later add a trusted server-to-server caller

Render injects `PORT`. The process binds `0.0.0.0` so the service is reachable.

Render web services allow HTTP responses to take up to 100 minutes, including on the Free plan. A Fish fallback request of about 115 seconds is within that limit. Free services still spin down after 15 minutes idle, and the first request after that can take about a minute to wake the instance. The Node server request timeout is set to 180 seconds so a 50s Hugging Face attempt plus a 110s Fish call can finish.

The filesystem is ephemeral; this relay keeps no persistent state beyond in-memory rate and daily counters and a cached Gradio client.

## Tests

```bash
npm test
```

Tests start a local mock provider and point `GROQ_BASE_URL` at it. They do not call real LLM APIs and do not need keys. TTS route tests use validation checks and local mocks for Hugging Face and Fish Audio; they do not require provider tokens.
