'use strict';

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { decode } = require('@msgpack/msgpack');
const { POPPY_REF_TEXT } = require('../tts');

const ROOT = path.join(__dirname, '..');
const ALLOWED_ORIGIN = 'https://mira-chat-0601.apps.grok.bot';
const DENIED_ORIGIN = 'https://evil.example';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function startMockGroq(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const raw = await readRequestBody(req);
        await handler(req, res, raw);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
      });
    });
    server.on('error', reject);
  });
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function waitForHealth(port, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Relay on port ${port} did not become healthy`);
}

async function startRelay(extraEnv) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    PORT: String(port),
    ALLOWED_ORIGINS: ALLOWED_ORIGIN,
    GROQ_API_KEY: '',
    XAI_API_KEY: '',
    GEMINI_API_KEY: '',
    GROQ_BASE_URL: '',
    XAI_BASE_URL: '',
    GEMINI_BASE_URL: '',
    RELAY_TOKEN: '',
    DAILY_GLOBAL_LIMIT: '300',
    HF_TOKEN: '',
    TTS_MOCK: '',
    FISH_API_KEY: '',
    FISH_BASE_URL: '',
    FISH_MOCK: '',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  child.on('exit', (code) => {
    if (code && code !== 0) {
      stderr += `\nrelay exited with ${code}`;
    }
  });
  try {
    await waitForHealth(port);
  } catch (err) {
    child.kill('SIGTERM');
    throw new Error(`${err.message}\n${stderr}`);
  }
  return {
    port,
    child,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

function chatPayload(overrides = {}) {
  return {
    systemPrompt: 'You are a helpful character.',
    messages: [{ role: 'user', content: 'Hello there' }],
    ...overrides,
  };
}

function chatHeaders(extra = {}) {
  return {
    Origin: ALLOWED_ORIGIN,
    'Content-Type': 'application/json',
    ...extra,
  };
}

describe('Character.Mind chat relay', () => {
  let mock;
  let relay;
  let mockState;

  before(async () => {
    mockState = {
      chatCalls: [],
      modelsCalls: 0,
      chatHandler: null,
    };

    mock = await startMockGroq(async (req, res, raw) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/openai/v1/models') {
        mockState.modelsCalls += 1;
        json(res, 200, {
          data: [
            { id: 'whisper-large-v3' },
            { id: 'openai/gpt-oss-20b' },
            { id: 'llama-3.1-8b-instant' },
          ],
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/openai/v1/chat/completions') {
        const body = raw ? JSON.parse(raw) : {};
        mockState.chatCalls.push(body);
        if (typeof mockState.chatHandler === 'function') {
          mockState.chatHandler(req, res, body);
          return;
        }
        json(res, 200, {
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Mocked Groq reply',
                reasoning: 'secret chain of thought',
              },
            },
          ],
        });
        return;
      }
      json(res, 404, { error: { message: 'not found' } });
    });

    relay = await startRelay({
      GROQ_API_KEY: 'test-groq-key',
      GROQ_BASE_URL: mock.baseUrl,
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (mock) {
      await new Promise((resolve) => mock.server.close(resolve));
    }
  });

  test('GET /healthz returns 200 ok', async () => {
    const res = await fetch(`${relay.url}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  });

  test('CORS allows the configured origin', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'OPTIONS',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    assert.match(res.headers.get('access-control-allow-methods') || '', /POST/);
    assert.match(res.headers.get('access-control-allow-headers') || '', /Content-Type/i);
    assert.match(res.headers.get('access-control-allow-headers') || '', /X-Relay-Token/i);
  });

  test('CORS denies unknown origins', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'OPTIONS',
      headers: {
        Origin: DENIED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type',
      },
    });
    assert.equal(res.headers.get('access-control-allow-origin'), null);

    const chat = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: {
        Origin: DENIED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(chat.status, 403);
    assert.equal(chat.headers.get('access-control-allow-origin'), null);
    const denied = await chat.json();
    assert.equal(denied.code, 'forbidden_origin');
  });

  test('rejects POST /api/chat when Origin is missing', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'forbidden_origin');
  });

  test('rejects invalid JSON with 400', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: '{not json',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'invalid_json');
  });

  test('rejects missing systemPrompt with 400', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'invalid_request');
  });

  test('rejects a bad message role with 400', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(
        chatPayload({
          messages: [{ role: 'system', content: 'nope' }],
        })
      ),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'invalid_request');
  });

  test('successful chat uses the mocked Groq provider', async () => {
    mockState.chatHandler = null;
    mockState.chatCalls = [];
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    const body = await res.json();
    assert.equal(body.reply, 'Mocked Groq reply');
    assert.equal(body.provider, 'groq');
    assert.equal(body.model, 'openai/gpt-oss-120b');
    assert.equal(mockState.chatCalls.length, 1);
    assert.equal(mockState.chatCalls[0].model, 'openai/gpt-oss-120b');
    assert.equal(mockState.chatCalls[0].reasoning_effort, 'low');
    assert.equal(mockState.chatCalls[0].include_reasoning, false);
    assert.equal(mockState.chatCalls[0].temperature, 0.8);
    assert.equal(mockState.chatCalls[0].top_p, 0.95);
    assert.equal(mockState.chatCalls[0].max_tokens, 600);
    assert.equal(mockState.chatCalls[0].messages[0].role, 'system');
  });

  test('empty Groq reply retries with low reasoning and honors max_completion_tokens', async () => {
    mockState.chatCalls = [];
    let calls = 0;
    mockState.chatHandler = (_req, res) => {
      calls += 1;
      if (calls === 1) {
        json(res, 200, { choices: [{ message: { role: 'assistant', content: '' } }] });
        return;
      }
      json(res, 200, {
        choices: [{ message: { role: 'assistant', content: 'Retry reply' } }],
      });
    };
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload({
        options: { max_completion_tokens: 700, reasoning_effort: 'high' },
      })),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.reply, 'Retry reply');
    assert.equal(mockState.chatCalls.length, 2);
    assert.equal(mockState.chatCalls[0].max_tokens, 700);
    assert.equal(mockState.chatCalls[0].reasoning_effort, 'high');
    assert.equal(mockState.chatCalls[1].reasoning_effort, 'low');
    assert.ok(mockState.chatCalls[1].max_tokens >= 1200);
    mockState.chatHandler = null;
  });

  test('falls back after Groq model_not_found', async () => {
    mockState.chatCalls = [];
    mockState.modelsCalls = 0;
    mockState.chatHandler = (_req, res, body) => {
      if (body.model === 'openai/gpt-oss-120b') {
        json(res, 404, {
          error: {
            message: 'The model `openai/gpt-oss-120b` has been decommissioned',
            code: 'model_not_found',
          },
        });
        return;
      }
      json(res, 200, {
        choices: [{ message: { role: 'assistant', content: 'Fallback model reply' } }],
      });
    };

    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.reply, 'Fallback model reply');
    assert.equal(body.provider, 'groq');
    assert.equal(body.model, 'openai/gpt-oss-20b');
    assert.equal(mockState.modelsCalls, 1);
    assert.equal(mockState.chatCalls.length, 2);
    mockState.chatHandler = null;
  });

  test('returns 429 when the provider rate-limits', async () => {
    mockState.chatHandler = (_req, res) => {
      json(res, 429, { error: { message: 'Rate limit exceeded' } });
    };
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.code, 'rate_limited');
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
    mockState.chatHandler = null;
  });
});

describe('no provider keys', () => {
  let relay;

  before(async () => {
    relay = await startRelay({
      GROQ_API_KEY: '',
      XAI_API_KEY: '',
      GEMINI_API_KEY: '',
    });
  });

  after(async () => {
    if (relay) await relay.stop();
  });

  test('returns 503 no_provider when no keys are set', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'no_provider');
  });
});

describe('daily global limit', () => {
  let mock;
  let relay;

  before(async () => {
    mock = await startMockGroq(async (req, res) => {
      json(res, 200, {
        choices: [{ message: { role: 'assistant', content: 'Limited reply' } }],
      });
    });
    relay = await startRelay({
      GROQ_API_KEY: 'test-groq-key',
      GROQ_BASE_URL: mock.baseUrl,
      DAILY_GLOBAL_LIMIT: '2',
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (mock) {
      await new Promise((resolve) => mock.server.close(resolve));
    }
  });

  test('returns 429 daily_limit after DAILY_GLOBAL_LIMIT is reached', async () => {
    for (let i = 0; i < 2; i += 1) {
      const ok = await fetch(`${relay.url}/api/chat`, {
        method: 'POST',
        headers: chatHeaders(),
        body: JSON.stringify(chatPayload()),
      });
      assert.equal(ok.status, 200);
    }

    const limited = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(limited.status, 429);
    const body = await limited.json();
    assert.equal(body.code, 'daily_limit');
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
  });
});

describe('optional relay token', () => {
  let mock;
  let relay;
  const token = 'test-relay-token';

  before(async () => {
    mock = await startMockGroq(async (req, res) => {
      json(res, 200, {
        choices: [{ message: { role: 'assistant', content: 'Token reply' } }],
      });
    });
    relay = await startRelay({
      GROQ_API_KEY: 'test-groq-key',
      GROQ_BASE_URL: mock.baseUrl,
      RELAY_TOKEN: token,
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (mock) {
      await new Promise((resolve) => mock.server.close(resolve));
    }
  });

  test('rejects chat when RELAY_TOKEN is set and X-Relay-Token is missing or wrong', async () => {
    const missing = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).code, 'unauthorized');

    const wrong = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders({ 'X-Relay-Token': 'nope' }),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).code, 'unauthorized');
  });

  test('accepts chat when X-Relay-Token matches RELAY_TOKEN', async () => {
    const res = await fetch(`${relay.url}/api/chat`, {
      method: 'POST',
      headers: chatHeaders({ 'X-Relay-Token': token }),
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.reply, 'Token reply');
  });
});

function tinyMp3Base64() {
  return Buffer.from('ID3fake-mp3-reference-clip').toString('base64');
}

function ttsPayload(overrides = {}) {
  return {
    text: 'Hello from Poppy.',
    ref_b64: tinyMp3Base64(),
    ref_mime: 'audio/mpeg',
    ...overrides,
  };
}

describe('TTS routes', () => {
  let relay;

  before(async () => {
    relay = await startRelay({
      GROQ_API_KEY: 'test-groq-key',
      HF_TOKEN: '',
      TTS_MOCK: '1',
    });
  });

  after(async () => {
    if (relay) await relay.stop();
  });

  test('GET /healthz still returns ok', async () => {
    const res = await fetch(`${relay.url}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  });

  test('GET /tts/health reports configured false without HF_TOKEN', async () => {
    const res = await fetch(`${relay.url}/tts/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { configured: false, fish: false });
  });

  test('POST /tts rejects a missing Origin with 403', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'forbidden_origin');
  });

  test('POST /tts accepts the Character.Mind Origin and returns mock audio', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /audio\/wav/);
    assert.equal(res.headers.get('x-tts-provider'), 'hf');
    assert.match(res.headers.get('access-control-expose-headers') || '', /X-TTS-Provider/i);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.slice(0, 4).toString('ascii'), 'RIFF');
  });

  test('POST /tts rejects text longer than 600 characters', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ text: 'a'.repeat(601) })),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'invalid_request');
  });

  test('POST /tts rejects a non-mpeg reference mime type', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ ref_mime: 'audio/wav' })),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'invalid_request');
  });

  test('POST /tts still succeeds on the HF mock path when refs is present', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(
        ttsPayload({
          refs: [{ b64: Buffer.from('ID3extra-clip').toString('base64'), text: 'Extra clip.' }],
        })
      ),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-tts-provider'), 'hf');
  });

  test('POST /tts rejects a disallowed Origin with 403', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: {
        Origin: DENIED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'forbidden_origin');
  });
});

describe('TTS health with token', () => {
  let relay;

  before(async () => {
    relay = await startRelay({
      HF_TOKEN: 'hf_test_token_not_a_real_secret_12',
    });
  });

  after(async () => {
    if (relay) await relay.stop();
  });

  test('GET /tts/health reports configured true when HF_TOKEN is set', async () => {
    const res = await fetch(`${relay.url}/tts/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { configured: true, fish: false });
    assert.equal(JSON.stringify(body).includes('hf_'), false);
  });
});

describe('TTS without mock or token', () => {
  let relay;

  before(async () => {
    relay = await startRelay({
      HF_TOKEN: '',
      TTS_MOCK: '',
    });
  });

  after(async () => {
    if (relay) await relay.stop();
  });

  test('POST /tts returns 503 tts_unavailable when HF_TOKEN is missing', async () => {
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, 'tts_unavailable');
    assert.equal(typeof body.detail, 'string');
    assert.equal(body.detail.includes('hf_'), false);
  });
});

describe('Fish Audio slow fallback', () => {
  let fishMock;
  let relay;
  let fishState;

  before(async () => {
    fishState = { calls: [] };
    fishMock = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const url = new URL(req.url, 'http://127.0.0.1');
          if (req.method !== 'POST' || url.pathname !== '/v1/tts') {
            json(res, 404, { error: 'not found' });
            return;
          }
          const packed = Buffer.concat(chunks);
          let decoded;
          try {
            decoded = decode(packed);
          } catch (err) {
            json(res, 400, { message: 'invalid msgpack' });
            return;
          }
          fishState.calls.push({
            authorization: req.headers.authorization,
            model: req.headers.model,
            contentType: req.headers['content-type'],
            decoded,
          });
          const audio = Buffer.from('ID3mock-fish-fallback-mp3');
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': audio.length,
          });
          res.end(audio);
        });
      });
      server.listen(0, '127.0.0.1', () => {
        resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
      });
      server.on('error', reject);
    });

    relay = await startRelay({
      HF_TOKEN: '',
      TTS_MOCK: 'fail',
      FISH_API_KEY: 'fish-test-key-not-real',
      FISH_BASE_URL: fishMock.baseUrl,
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (fishMock) {
      await new Promise((resolve) => fishMock.server.close(resolve));
    }
  });

  test('GET /tts/health reports fish true when FISH_API_KEY is set', async () => {
    const res = await fetch(`${relay.url}/tts/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { configured: false, fish: true });
    assert.equal(JSON.stringify(body).includes('fish-test-key'), false);
  });

  test('does not call Fish when HF fails and allow_slow is omitted', async () => {
    fishState.calls = [];
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, 'tts_unavailable');
    assert.equal(fishState.calls.length, 0);
  });

  test('falls back to Fish when HF fails and allow_slow is true', async () => {
    fishState.calls = [];
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true })),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(res.headers.get('x-tts-provider'), 'fish');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.toString('utf8'), 'ID3mock-fish-fallback-mp3');
    assert.equal(fishState.calls.length, 1);
    assert.equal(fishState.calls[0].authorization, 'Bearer fish-test-key-not-real');
    assert.equal(fishState.calls[0].model, 's3-pro-free');
    assert.equal(fishState.calls[0].contentType, 'application/msgpack');
    assert.equal(fishState.calls[0].decoded.text, 'Hello from Poppy.');
    assert.equal(fishState.calls[0].decoded.format, 'mp3');
    assert.equal(fishState.calls[0].decoded.references[0].text, POPPY_REF_TEXT);
    const refAudio = fishState.calls[0].decoded.references[0].audio;
    assert.equal(Buffer.from(refAudio).toString('utf8'), 'ID3fake-mp3-reference-clip');
  });

  test('uses optional ref_text as the Fish reference transcript', async () => {
    fishState.calls = [];
    const override = 'Custom Poppy reference transcript.';
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true, ref_text: override })),
    });
    assert.equal(res.status, 200);
    assert.equal(fishState.calls.length, 1);
    assert.equal(fishState.calls[0].decoded.references[0].text, override);
  });

  test('sends one Fish reference per refs item when refs is present', async () => {
    fishState.calls = [];
    const refs = [
      { b64: Buffer.from('ID3clip-one').toString('base64'), text: 'First clip transcript.' },
      { b64: Buffer.from('ID3clip-two').toString('base64'), text: 'Second clip transcript.' },
    ];
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true, refs })),
    });
    assert.equal(res.status, 200);
    assert.equal(fishState.calls.length, 1);
    assert.equal(fishState.calls[0].decoded.references.length, 2);
    assert.equal(fishState.calls[0].decoded.references[0].text, 'First clip transcript.');
    assert.equal(fishState.calls[0].decoded.references[1].text, 'Second clip transcript.');
    assert.equal(Buffer.from(fishState.calls[0].decoded.references[0].audio).toString('utf8'), 'ID3clip-one');
    assert.equal(Buffer.from(fishState.calls[0].decoded.references[1].audio).toString('utf8'), 'ID3clip-two');
  });

  test('rejects more than 4 refs items', async () => {
    const refs = Array.from({ length: 5 }, (_, i) => ({
      b64: Buffer.from(`ID3clip-${i}`).toString('base64'),
      text: `Clip ${i}`,
    }));
    const res = await fetch(`${relay.url}/tts`, {
      method: 'POST',
      headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true, refs })),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'invalid_request');
  });
});

describe('HF quota cooldown', () => {
  let relay;
  before(async () => {
    relay = await startRelay({ TTS_MOCK: 'quota', FISH_MOCK: '1', FISH_API_KEY: 'fish-test-key' });
  });
  after(async () => { if (relay) await relay.stop(); });

  test('quota failure falls back to Fish, then skips HF during cooldown', async () => {
    const first = await fetch(`${relay.url}/tts`, {
      method: 'POST', headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true })),
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-tts-provider'), 'fish');
    await first.arrayBuffer();

    const fast = await fetch(`${relay.url}/tts`, {
      method: 'POST', headers: chatHeaders(),
      body: JSON.stringify(ttsPayload()),
    });
    assert.equal(fast.status, 503);
    const body = await fast.json();
    assert.match(body.detail, /cooldown/);

    const second = await fetch(`${relay.url}/tts`, {
      method: 'POST', headers: chatHeaders(),
      body: JSON.stringify(ttsPayload({ allow_slow: true })),
    });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-tts-provider'), 'fish');
    await second.arrayBuffer();
  });
});
