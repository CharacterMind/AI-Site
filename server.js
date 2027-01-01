'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { URL } = require('node:url');
const {
  hfToken,
  fishApiKey,
  ttsConfigured,
  fishConfigured,
  shortDetail,
  validateTtsBody,
  synthesizeWithFallback,
} = require('./tts');

const DEFAULT_PORT = 10000;
const MAX_BODY_BYTES = 200 * 1024;
const MAX_TTS_BODY_BYTES = 5 * 1024 * 1024;
const RATE_LIMIT_MAX = 10;
const TTS_RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const DAILY_IP_LIMIT = 150;
const DEFAULT_DAILY_GLOBAL_LIMIT = 300;
const MAX_MESSAGES = 40;
const MAX_SYSTEM_PROMPT_CHARS = 12_000;
const MAX_CONTENT_CHARS = 4_000;
const MAX_TOKENS_CAP = 2000;
const PROVIDER_TIMEOUT_MS = 30_000;
const HTTP_REQUEST_TIMEOUT_MS = 180_000;

const DEFAULT_ALLOWED_ORIGINS = 'https://mira-chat-0601.apps.grok.bot';
const DEFAULT_GROQ_BASE = 'https://api.groq.com';
const DEFAULT_XAI_BASE = 'https://api.x.ai';
const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';

const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
const GROQ_FALLBACK_MODEL = 'openai/gpt-oss-20b';
const XAI_DEFAULT_MODEL = 'grok-4.20-non-reasoning';
const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';

const DEFAULT_TEMPERATURE = 0.8;
const DEFAULT_TOP_P = 0.95;
const DEFAULT_MAX_TOKENS = 600;
const DEFAULT_REASONING_EFFORT = 'low';

const rateLimitHits = new Map();
const ttsRateLimitHits = new Map();
let dailyWindow = {
  day: utcDayKey(),
  globalCount: 0,
  perIp: new Map(),
};

function envString(name, fallback) {
  const value = process.env[name];
  if (typeof value === 'string' && value.trim()) return value.trim();
  return fallback;
}

function allowedOrigins() {
  return envString('ALLOWED_ORIGINS', DEFAULT_ALLOWED_ORIGINS)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function utcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function dailyGlobalLimit() {
  const raw = envString('DAILY_GLOBAL_LIMIT', String(DEFAULT_DAILY_GLOBAL_LIMIT));
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DAILY_GLOBAL_LIMIT;
  return Math.floor(parsed);
}

function relayToken() {
  return envString('RELAY_TOKEN', '');
}

function requestOrigin(req) {
  const origin = req.headers.origin;
  return typeof origin === 'string' ? origin.trim() : '';
}

function hasAllowedOrigin(req) {
  const origin = requestOrigin(req);
  return Boolean(origin) && allowedOrigins().includes(origin);
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function hasValidRelayToken(req) {
  const expected = relayToken();
  if (!expected) return true;
  const provided = req.headers['x-relay-token'];
  if (typeof provided !== 'string') return false;
  return safeEqual(provided, expected);
}

function groqBaseUrl() {
  return envString('GROQ_BASE_URL', DEFAULT_GROQ_BASE).replace(/\/+$/, '');
}

function xaiBaseUrl() {
  return envString('XAI_BASE_URL', DEFAULT_XAI_BASE).replace(/\/+$/, '');
}

function geminiBaseUrl() {
  return envString('GEMINI_BASE_URL', DEFAULT_GEMINI_BASE).replace(/\/+$/, '');
}

function providerKeys() {
  return {
    groq: envString('GROQ_API_KEY', ''),
    xai: envString('XAI_API_KEY', ''),
    gemini: envString('GEMINI_API_KEY', ''),
  };
}

function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  const keys = providerKeys();
  for (const key of Object.values(keys)) {
    if (key) out = out.split(key).join('[redacted]');
  }
  const token = relayToken();
  if (token) out = out.split(token).join('[redacted]');
  const huggingFace = hfToken();
  if (huggingFace) out = out.split(huggingFace).join('[redacted]');
  const fishKey = fishApiKey();
  if (fishKey) out = out.split(fishKey).join('[redacted]');
  return out.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[redacted]');
}

function logError(message, extra) {
  const safe = extra ? redactSecrets(String(extra)) : '';
  console.error(safe ? `${message}: ${safe}` : message);
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return String(forwarded[0]).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function pruneRateLimit(now) {
  for (const [ip, stamps] of rateLimitHits) {
    const kept = stamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (kept.length === 0) rateLimitHits.delete(ip);
    else rateLimitHits.set(ip, kept);
  }
}

function allowRequest(ip) {
  const now = Date.now();
  if (rateLimitHits.size > 5000) pruneRateLimit(now);
  const stamps = (rateLimitHits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (stamps.length >= RATE_LIMIT_MAX) {
    rateLimitHits.set(ip, stamps);
    return false;
  }
  stamps.push(now);
  rateLimitHits.set(ip, stamps);
  return true;
}

function ensureDailyWindow() {
  const day = utcDayKey();
  if (dailyWindow.day !== day) {
    dailyWindow = { day, globalCount: 0, perIp: new Map() };
  }
}

function allowDailyRequest(ip) {
  ensureDailyWindow();
  if (dailyWindow.globalCount >= dailyGlobalLimit()) return false;
  const used = dailyWindow.perIp.get(ip) || 0;
  if (used >= DAILY_IP_LIMIT) return false;
  dailyWindow.globalCount += 1;
  dailyWindow.perIp.set(ip, used + 1);
  return true;
}

function allowTtsRequest(ip) {
  const now = Date.now();
  if (ttsRateLimitHits.size > 5000) {
    for (const [key, stamps] of ttsRateLimitHits) {
      const kept = stamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (kept.length === 0) ttsRateLimitHits.delete(key);
      else ttsRateLimitHits.set(key, kept);
    }
  }
  const stamps = (ttsRateLimitHits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (stamps.length >= TTS_RATE_LIMIT_MAX) {
    ttsRateLimitHits.set(ip, stamps);
    return false;
  }
  stamps.push(now);
  ttsRateLimitHits.set(ip, stamps);
  return true;
}

function corsHeaders(req) {
  const headers = {
    Vary: 'Origin',
  };
  const origin = req.headers.origin;
  if (typeof origin === 'string' && allowedOrigins().includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Relay-Token';
    headers['Access-Control-Expose-Headers'] = 'X-TTS-Provider';
  }
  return headers;
}

function send(res, status, body, headers, contentType) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': contentType || (typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8'),
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendJson(res, status, body, headers) {
  send(res, status, body, headers, 'application/json; charset=utf-8');
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Request body too large');
        err.code = 'body_too_large';
        fail(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => {
      const err = new Error('Request aborted');
      err.code = 'aborted';
      fail(err);
    });
  });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateChatBody(body) {
  if (!isPlainObject(body)) {
    return 'Request body must be a JSON object';
  }
  if (typeof body.systemPrompt !== 'string' || !body.systemPrompt.trim()) {
    return 'systemPrompt is required and must be a non-empty string';
  }
  if (body.messages !== undefined) {
    if (!Array.isArray(body.messages)) {
      return 'messages must be an array';
    }
    for (let i = 0; i < body.messages.length; i += 1) {
      const message = body.messages[i];
      if (!isPlainObject(message)) {
        return `messages[${i}] must be an object`;
      }
      if (message.role !== 'user' && message.role !== 'assistant') {
        return `messages[${i}].role must be 'user' or 'assistant'`;
      }
      if (typeof message.content !== 'string') {
        return `messages[${i}].content must be a string`;
      }
    }
  }
  if (body.options !== undefined && !isPlainObject(body.options)) {
    return 'options must be an object';
  }
  return null;
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function resolveOptions(options) {
  const opts = isPlainObject(options) ? options : {};
  return {
    temperature: numberOr(opts.temperature, DEFAULT_TEMPERATURE),
    top_p: numberOr(opts.top_p, DEFAULT_TOP_P),
    // The app sends max_completion_tokens; accept both names or the effort
    // budget is silently replaced by the default and reasoning can eat it all.
    max_tokens: Math.min(
      numberOr(opts.max_tokens, numberOr(opts.max_completion_tokens, DEFAULT_MAX_TOKENS)),
      MAX_TOKENS_CAP
    ),
    model: typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : '',
    reasoning_effort:
      typeof opts.reasoning_effort === 'string' && opts.reasoning_effort.trim()
        ? opts.reasoning_effort.trim()
        : DEFAULT_REASONING_EFFORT,
  };
}

function stripReasoning(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim();
}

function extractOpenAiReply(payload) {
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const message = choice && choice.message ? choice.message : null;
  if (!message) return '';
  if (typeof message.content === 'string') return stripReasoning(message.content);
  if (Array.isArray(message.content)) {
    const joined = message.content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('');
    return stripReasoning(joined);
  }
  return '';
}

function extractGeminiReply(payload) {
  const candidate = payload && Array.isArray(payload.candidates) ? payload.candidates[0] : null;
  const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
    ? candidate.content.parts
    : [];
  const joined = parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('');
  return stripReasoning(joined);
}

function errorText(payload, raw) {
  if (payload && typeof payload === 'object') {
    if (typeof payload.error === 'string') return payload.error;
    if (payload.error && typeof payload.error.message === 'string') return payload.error.message;
    if (typeof payload.message === 'string') return payload.message;
    try {
      return JSON.stringify(payload);
    } catch {
      return raw || '';
    }
  }
  return raw || '';
}

function isRateLimited(status) {
  return status === 429;
}

function isModelMissing(status, payload, raw) {
  if (status === 404) return true;
  const text = `${errorText(payload, raw)} ${raw || ''}`.toLowerCase();
  return (
    text.includes('model_not_found') ||
    text.includes('decommissioned') ||
    text.includes('does not exist') ||
    text.includes('model not found')
  );
}

function isChatModelId(id) {
  if (typeof id !== 'string' || !id) return false;
  const lower = id.toLowerCase();
  if (
    lower.includes('whisper') ||
    lower.includes('tts') ||
    lower.includes('playai') ||
    lower.includes('guard') ||
    lower.includes('embed')
  ) {
    return false;
  }
  return true;
}

async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const raw = await response.text();
    let payload = null;
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
    }
    return { status: response.status, payload, raw };
  } finally {
    clearTimeout(timer);
  }
}

function openAiMessages(systemPrompt, messages) {
  return [{ role: 'system', content: systemPrompt }, ...messages];
}

async function callOpenAiCompatible({ url, apiKey, model, systemPrompt, messages, options, extraBody }) {
  const body = {
    model,
    messages: openAiMessages(systemPrompt, messages),
    temperature: options.temperature,
    top_p: options.top_p,
    max_tokens: options.max_tokens,
    ...extraBody,
  };
  const result = await fetchJson(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return result;
}

async function listGroqModels(apiKey) {
  const result = await fetchJson(`${groqBaseUrl()}/openai/v1/models`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (result.status < 200 || result.status >= 300 || !result.payload) {
    return [];
  }
  const data = Array.isArray(result.payload.data) ? result.payload.data : [];
  return data.map((item) => (item && typeof item.id === 'string' ? item.id : '')).filter(Boolean);
}

function pickGroqFallbackModel(available, failedModel) {
  const ids = available.filter((id) => id !== failedModel);
  if (ids.includes(GROQ_DEFAULT_MODEL)) return GROQ_DEFAULT_MODEL;
  if (ids.includes(GROQ_FALLBACK_MODEL)) return GROQ_FALLBACK_MODEL;
  return ids.find(isChatModelId) || '';
}

async function callGroq({ apiKey, systemPrompt, messages, options }) {
  const requestedModel = options.model || GROQ_DEFAULT_MODEL;
  const extraBody = {
    reasoning_effort: options.reasoning_effort,
    include_reasoning: false,
  };

  const attempt = async (model, overrides = {}) => {
    const result = await callOpenAiCompatible({
      url: `${groqBaseUrl()}/openai/v1/chat/completions`,
      apiKey,
      model,
      systemPrompt,
      messages,
      options: { ...options, ...(overrides.options || {}) },
      extraBody: { ...extraBody, ...(overrides.extraBody || {}) },
    });
    return { ...result, model };
  };

  let result = await attempt(requestedModel);
  if (result.status >= 200 && result.status < 300) {
    const reply = extractOpenAiReply(result.payload);
    if (reply) {
      return { ok: true, reply, model: result.model, provider: 'groq' };
    }
    // Empty reply: reasoning likely consumed the whole token budget.
    // Retry once with low reasoning and a larger budget instead of failing.
    result = await attempt(requestedModel, {
      options: { max_tokens: Math.max(options.max_tokens, 1200) },
      extraBody: { reasoning_effort: 'low' },
    });
    if (result.status >= 200 && result.status < 300) {
      const retryReply = extractOpenAiReply(result.payload);
      if (retryReply) {
        return { ok: true, reply: retryReply, model: result.model, provider: 'groq' };
      }
      return { ok: false, rateLimited: false, error: 'empty_reply' };
    }
  }

  if (result.status >= 500) {
    // Transient provider failure: one retry before giving up.
    result = await attempt(requestedModel);
    if (result.status >= 200 && result.status < 300) {
      const reply = extractOpenAiReply(result.payload);
      if (reply) {
        return { ok: true, reply, model: result.model, provider: 'groq' };
      }
      return { ok: false, rateLimited: false, error: 'empty_reply' };
    }
  }

  if (isModelMissing(result.status, result.payload, result.raw)) {
    const available = await listGroqModels(apiKey);
    const fallbackModel = pickGroqFallbackModel(available, requestedModel);
    if (fallbackModel) {
      result = await attempt(fallbackModel);
      if (result.status >= 200 && result.status < 300) {
        const reply = extractOpenAiReply(result.payload);
        if (!reply) {
          return { ok: false, rateLimited: false, error: 'empty_reply' };
        }
        return { ok: true, reply, model: result.model, provider: 'groq' };
      }
    }
  }

  if (isRateLimited(result.status)) {
    return { ok: false, rateLimited: true, error: 'rate_limited' };
  }
  logError('Groq request failed', `status=${result.status} ${errorText(result.payload, result.raw)}`);
  return { ok: false, rateLimited: false, error: 'provider_error' };
}

async function callXai({ apiKey, systemPrompt, messages, options }) {
  const model = options.model || XAI_DEFAULT_MODEL;
  const result = await callOpenAiCompatible({
    url: `${xaiBaseUrl()}/v1/chat/completions`,
    apiKey,
    model,
    systemPrompt,
    messages,
    options,
  });
  if (result.status >= 200 && result.status < 300) {
    const reply = extractOpenAiReply(result.payload);
    if (!reply) {
      return { ok: false, rateLimited: false, error: 'empty_reply' };
    }
    return { ok: true, reply, model, provider: 'xai' };
  }
  if (isRateLimited(result.status)) {
    return { ok: false, rateLimited: true, error: 'rate_limited' };
  }
  logError('xAI request failed', `status=${result.status} ${errorText(result.payload, result.raw)}`);
  return { ok: false, rateLimited: false, error: 'provider_error' };
}

async function callGemini({ apiKey, systemPrompt, messages, options }) {
  const model = options.model || GEMINI_DEFAULT_MODEL;
  const contents = messages.map((message) => ({
    role: message.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: message.content }],
  }));
  const result = await fetchJson(
    `${geminiBaseUrl()}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: {
          temperature: options.temperature,
          topP: options.top_p,
          maxOutputTokens: options.max_tokens,
        },
      }),
    }
  );
  if (result.status >= 200 && result.status < 300) {
    const reply = extractGeminiReply(result.payload);
    if (!reply) {
      return { ok: false, rateLimited: false, error: 'empty_reply' };
    }
    return { ok: true, reply, model, provider: 'gemini' };
  }
  if (isRateLimited(result.status)) {
    return { ok: false, rateLimited: true, error: 'rate_limited' };
  }
  logError('Gemini request failed', `status=${result.status} ${errorText(result.payload, result.raw)}`);
  return { ok: false, rateLimited: false, error: 'provider_error' };
}

async function relayChat({ systemPrompt, messages, options }) {
  const keys = providerKeys();
  const providers = [];
  if (keys.groq) providers.push(() => callGroq({ apiKey: keys.groq, systemPrompt, messages, options }));
  if (keys.xai) providers.push(() => callXai({ apiKey: keys.xai, systemPrompt, messages, options }));
  if (keys.gemini) providers.push(() => callGemini({ apiKey: keys.gemini, systemPrompt, messages, options }));

  if (providers.length === 0) {
    return { status: 503, body: { code: 'no_provider', message: 'No LLM provider is configured.' } };
  }

  const outcomes = [];
  for (const run of providers) {
    try {
      const result = await run();
      if (result.ok) {
        return {
          status: 200,
          body: { reply: result.reply, provider: result.provider, model: result.model },
        };
      }
      outcomes.push(result);
    } catch (err) {
      logError('Provider request threw', err && err.message ? err.message : 'unknown error');
      outcomes.push({ ok: false, rateLimited: false, error: 'provider_error' });
    }
  }

  if (outcomes.length > 0 && outcomes.every((item) => item.rateLimited)) {
    return {
      status: 429,
      body: {
        code: 'rate_limited',
        message: 'The chat service is busy right now. Please wait a moment and try again.',
      },
    };
  }

  return {
    status: 502,
    body: { code: 'provider_error', message: 'The chat providers are unavailable right now.' },
  };
}

function capChatInput(systemPrompt, messages) {
  return {
    systemPrompt: systemPrompt.slice(0, MAX_SYSTEM_PROMPT_CHARS),
    messages: messages.slice(-MAX_MESSAGES).map((message) => ({
      role: message.role,
      content: message.content.slice(0, MAX_CONTENT_CHARS),
    })),
  };
}

async function handleChat(req, res, headers) {
  if (!hasAllowedOrigin(req)) {
    sendJson(
      res,
      403,
      { code: 'forbidden_origin', message: 'This origin is not allowed to use the chat relay.' },
      headers
    );
    return;
  }

  if (!hasValidRelayToken(req)) {
    sendJson(
      res,
      401,
      { code: 'unauthorized', message: 'A valid relay token is required.' },
      headers
    );
    return;
  }

  const ip = clientIp(req);
  if (!allowRequest(ip)) {
    sendJson(
      res,
      429,
      {
        code: 'rate_limited',
        message: 'Too many requests. Please wait a moment and try again.',
      },
      headers
    );
    return;
  }

  if (!allowDailyRequest(ip)) {
    sendJson(
      res,
      429,
      {
        code: 'daily_limit',
        message: 'The chat service has reached today\'s usage limit. Please try again tomorrow.',
      },
      headers
    );
    return;
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    if (err && err.code === 'body_too_large') {
      sendJson(res, 413, { code: 'payload_too_large', message: 'Request body is too large.' }, headers);
      return;
    }
    sendJson(res, 400, { code: 'invalid_request', message: 'Could not read request body.' }, headers);
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8') || '');
  } catch {
    sendJson(res, 400, { code: 'invalid_json', message: 'Request body must be valid JSON.' }, headers);
    return;
  }

  const validationError = validateChatBody(parsed);
  if (validationError) {
    sendJson(res, 400, { code: 'invalid_request', message: validationError }, headers);
    return;
  }

  const capped = capChatInput(
    parsed.systemPrompt,
    Array.isArray(parsed.messages) ? parsed.messages : []
  );
  const options = resolveOptions(parsed.options);
  const result = await relayChat({
    systemPrompt: capped.systemPrompt,
    messages: capped.messages,
    options,
  });
  sendJson(res, result.status, result.body, headers);
}

function sendTtsUnavailable(res, headers, detail) {
  sendJson(
    res,
    503,
    { error: 'tts_unavailable', detail: shortDetail({ message: detail }) },
    headers
  );
}

async function handleTts(req, res, headers) {
  if (!hasAllowedOrigin(req)) {
    sendJson(
      res,
      403,
      { code: 'forbidden_origin', message: 'This origin is not allowed to use the chat relay.' },
      headers
    );
    return;
  }

  if (!hasValidRelayToken(req)) {
    sendJson(
      res,
      401,
      { code: 'unauthorized', message: 'A valid relay token is required.' },
      headers
    );
    return;
  }

  if (!allowTtsRequest(clientIp(req))) {
    sendJson(
      res,
      429,
      {
        code: 'rate_limited',
        message: 'Too many TTS requests. Please wait a moment and try again.',
      },
      headers
    );
    return;
  }

  let raw;
  try {
    raw = await readBody(req, MAX_TTS_BODY_BYTES);
  } catch (err) {
    if (err && err.code === 'body_too_large') {
      sendJson(res, 413, { error: 'payload_too_large', detail: 'Request body is too large.' }, headers);
      return;
    }
    sendJson(res, 400, { error: 'invalid_request', detail: 'Could not read request body.' }, headers);
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8') || '');
  } catch {
    sendJson(res, 400, { error: 'invalid_json', detail: 'Request body must be valid JSON.' }, headers);
    return;
  }

  const validated = validateTtsBody(parsed);
  if (validated.error) {
    sendJson(res, 400, { error: 'invalid_request', detail: validated.error }, headers);
    return;
  }

  try {
    const audio = await synthesizeWithFallback({
      text: validated.text,
      audio: validated.audio,
      mimeType: validated.mimeType,
      allowSlow: validated.allowSlow,
      refText: validated.refText,
      refs: validated.refs,
      character: typeof parsed.character === 'string' ? parsed.character : '',
    });
    res.writeHead(200, {
      'Content-Type': audio.contentType || 'audio/wav',
      'Content-Length': audio.bytes.length,
      'Cache-Control': 'no-store',
      'X-TTS-Provider': audio.provider,
      ...headers,
    });
    res.end(audio.bytes);
  } catch (err) {
    logError('TTS request failed', err && err.message ? err.message : 'unknown error');
    sendTtsUnavailable(res, headers, shortDetail(err));
  }
}

function requestPath(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

async function onRequest(req, res) {
  const headers = corsHeaders(req);
  const path = requestPath(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (req.method === 'GET' && path === '/healthz') {
    send(res, 200, 'ok', headers, 'text/plain; charset=utf-8');
    return;
  }

  if (req.method === 'GET' && path === '/tts/health') {
    sendJson(res, 200, { configured: ttsConfigured(), fish: fishConfigured() }, headers);
    return;
  }

  if (req.method === 'POST' && path === '/api/chat') {
    try {
      await handleChat(req, res, headers);
    } catch (err) {
      logError('Unhandled chat error', err && err.message ? err.message : 'unknown error');
      if (!res.headersSent) {
        sendJson(
          res,
          502,
          { code: 'provider_error', message: 'The chat providers are unavailable right now.' },
          headers
        );
      }
    }
    return;
  }

  if (req.method === 'POST' && path === '/tts') {
    try {
      await handleTts(req, res, headers);
    } catch (err) {
      logError('Unhandled TTS error', err && err.message ? err.message : 'unknown error');
      if (!res.headersSent) {
        sendTtsUnavailable(res, headers, 'TTS request failed');
      }
    }
    return;
  }

  sendJson(res, 404, { code: 'not_found', message: 'Not found.' }, headers);
}

function createServer() {
  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      logError('Unhandled server error', err && err.message ? err.message : 'unknown error');
      if (!res.headersSent) {
        sendJson(res, 500, { code: 'internal_error', message: 'Internal server error.' }, corsHeaders(req));
      }
    });
  });
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.timeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = Math.max(server.headersTimeout || 60_000, 65_000);
  return server;
}

function start(port = Number(process.env.PORT) || DEFAULT_PORT) {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      const address = server.address();
      const bound = address && typeof address === 'object' ? address.port : port;
      console.log(`Character.Mind chat relay listening on 0.0.0.0:${bound}`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start server', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  start,
  MAX_BODY_BYTES,
  MAX_TTS_BODY_BYTES,
};
