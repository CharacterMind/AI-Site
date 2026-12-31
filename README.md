# Character.Mind chat relay

Small Node 20 HTTP service that relays Character.Mind chat requests to free LLM providers. API keys stay on the server in Render environment variables. The process uses only Node built-in `http` and `fetch` (no npm dependencies).

## Requirements

- Node.js 20 or newer

## Run locally

```bash
export GROQ_API_KEY=your_groq_key
# optional fallbacks:
# export XAI_API_KEY=your_xai_key
# export GEMINI_API_KEY=your_gemini_key
npm start
```

The server listens on `0.0.0.0:$PORT` (default `10000`).

```bash
curl -s http://127.0.0.1:10000/healthz
```

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | no | Listen port. Defaults to `10000`. Render sets this automatically. |
| `GROQ_API_KEY` | no* | Groq API key. First provider in the fallback chain. |
| `XAI_API_KEY` | no* | xAI API key. Used if Groq is missing or fails. |
| `GEMINI_API_KEY` | no* | Gemini API key. Used if Groq and xAI are missing or fail. |
| `ALLOWED_ORIGINS` | no | Comma-separated browser origins allowed to call `POST /api/chat`. Default: `https://mira-chat-0601.apps.grok.bot`. |
| `DAILY_GLOBAL_LIMIT` | no | Max successful-path chat requests per UTC day across all clients. Default: `300`. Resets at UTC midnight. |
| `RELAY_TOKEN` | no | Optional shared secret. When set, `POST /api/chat` must send a matching `X-Relay-Token` header. Leave unset for the public web app. Intended for future server-to-server use. |
| `GROQ_BASE_URL` | no | Override Groq origin (default `https://api.groq.com`). Useful for local mocks. |
| `XAI_BASE_URL` | no | Override xAI origin (default `https://api.x.ai`). |
| `GEMINI_BASE_URL` | no | Override Gemini origin (default `https://generativelanguage.googleapis.com`). |

\*At least one provider key must be set or `POST /api/chat` returns `503` with `{ "code": "no_provider" }`.

Never commit real keys. Put them in Render env vars or a local untracked `.env` that you load yourself.

## Endpoints

### `GET /healthz`

Returns `200` with body `ok`. Used as the Render health check.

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

The request must include an `Origin` header whose value is in `ALLOWED_ORIGINS`. Browsers send this automatically on cross-origin `POST`. Missing or unknown origins are rejected; `Referer` is not accepted as a substitute.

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

### CORS

The service echoes `Access-Control-Allow-Origin` only when the request `Origin` is in `ALLOWED_ORIGINS`. Preflight `OPTIONS` allows `POST` and the `Content-Type` and `X-Relay-Token` headers.

`POST /api/chat` also requires that same allowed `Origin`. CORS alone is not enough: a missing or disallowed origin gets `403` `{ "code": "forbidden_origin" }`.

### Rate limit

`POST /api/chat` is limited per IP to 10 requests per minute and 150 requests per UTC day. A global cap of `DAILY_GLOBAL_LIMIT` (default 300) also applies and resets at UTC midnight. The first `x-forwarded-for` entry is used when present.

These counters live in process memory, so a restart clears them.

### Optional relay token

If `RELAY_TOKEN` is set, requests must include `X-Relay-Token` with the same value. Comparison is constant-time. If the env var is unset, the token check is skipped. This is reserved for future server-to-server callers; the public Character.Mind web app does not need it today.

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
| Build Command | *(leave empty — no dependencies)* |
| Start Command | `npm start` |
| Health Check Path | `/healthz` |
| Instance | Free or Starter is enough for this relay |

Environment variables to set in the Render dashboard (do not put them in the repo):

- `GROQ_API_KEY`
- `XAI_API_KEY` (optional fallback)
- `GEMINI_API_KEY` (optional fallback)
- `ALLOWED_ORIGINS` if the Character.Mind web app origin differs from the default
- `DAILY_GLOBAL_LIMIT` if you want a daily cap other than 300
- `RELAY_TOKEN` only if you later add a trusted server-to-server caller

Render injects `PORT`. The process binds `0.0.0.0` so the service is reachable.

The filesystem is ephemeral; this relay keeps no persistent state beyond in-memory rate and daily counters.

## Tests

```bash
npm test
```

Tests start a local mock provider and point `GROQ_BASE_URL` at it. They do not call real LLM APIs and do not need keys.
