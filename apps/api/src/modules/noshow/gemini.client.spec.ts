import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';

const FAKE_KEY = 'local-test-key-never-sent';
const PROMPT = 'Fictional first booking; lead time 12 hours.';
let env: typeof import('../../lib/env.js').env;
let generateRiskNote: typeof import('./gemini.client.js').generateRiskNote;
let fetchMock: ReturnType<typeof installFetchMock>;
function installFetchMock(mock: typeof import('node:test').mock) {
  return mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected fetch in mocked test');
  });
}

before(async () => {
  // Explicit test-only values; this file never connects to a database or API.
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.env.MONGODB_URI ?? '', /^mongodb:\/\/(?:localhost|127\.0\.0\.1):\d+\/atomicqueue_test/i);
  assert.match(process.env.REDIS_URL ?? '', /^redis:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/\d+)?$/);
  process.env.GEMINI_API_KEY = FAKE_KEY;
  delete process.env.GEMINI_MODEL;
  // A fetch mock is installed before loading the provider module. No network
  // request can escape even if a test fails.
  const { mock } = await import('node:test');
  fetchMock = installFetchMock(mock);
  ({ env } = await import('../../lib/env.js'));
  ({ generateRiskNote } = await import('./gemini.client.js'));
});

after(() => {
  fetchMock?.mock.restore();
  delete process.env.GEMINI_API_KEY;
});

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

test('default Gemini model is a supported stable Flash-Lite endpoint; key is header-only', async () => {
  assert.equal(env.GEMINI_MODEL, 'gemini-3.5-flash-lite');
  fetchMock.mock.mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(String(input), 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
    assert.ok(!String(input).includes(FAKE_KEY));
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), FAKE_KEY);
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.contents[0].parts[0].text, PROMPT);
    assert.equal(body.generationConfig.maxOutputTokens, 200);
    assert.equal('temperature' in body.generationConfig, false);
    return response({ candidates: [{ content: { parts: [{ text: '  Limited history.  ' }] } }] });
  });
  assert.equal(await generateRiskNote(PROMPT), 'Limited history.');
});

test('visible answer excludes thought and non-text parts and preserves split text', async () => {
  fetchMock.mock.mockImplementation(async () => response({
    candidates: [{ content: { parts: [
      { text: 'Hidden analysis', thought: true },
      { thoughtSignature: 'signature-only' },
      { text: 'First booking; ' },
      { text: 'history unavailable.' },
    ] } }],
  }));
  assert.equal(await generateRiskNote(PROMPT), 'First booking; history unavailable.');
});

test('a configured model override stays respected and provider failure is optional', async () => {
  const old = env.GEMINI_MODEL;
  env.GEMINI_MODEL = 'gemini-3.1-flash-lite';
  try {
    let requestedUrl = '';
    fetchMock.mock.mockImplementation(async (input: Parameters<typeof fetch>[0]) => {
      requestedUrl = String(input);
      return response({ error: { status: 'NOT_FOUND', message: 'private provider diagnostic' } }, 404);
    });
    assert.equal(await generateRiskNote(PROMPT), null);
    assert.match(requestedUrl, /\/gemini-3\.1-flash-lite:generateContent$/);
  } finally { env.GEMINI_MODEL = old; }
});

test('missing key does not call Gemini', async () => {
  const key = env.GEMINI_API_KEY;
  env.GEMINI_API_KEY = undefined;
  const calls = fetchMock.mock.callCount();
  try {
    assert.equal(await generateRiskNote(PROMPT), null);
    assert.equal(fetchMock.mock.callCount(), calls);
  } finally { env.GEMINI_API_KEY = key; }
});

test('empty or blocked response and transport failure stay non-fatal', async () => {
  fetchMock.mock.mockImplementation(async () => response({ promptFeedback: { blockReason: 'SAFETY' } }));
  assert.equal(await generateRiskNote(PROMPT), null);
  fetchMock.mock.mockImplementation(async () => { throw new TypeError('mock network failure'); });
  assert.equal(await generateRiskNote(PROMPT), null);
});


test('provider failures never log keys, prompt text, or provider response bodies', async () => {
  const { mock } = await import('node:test');
  const { logger } = await import('../../lib/logger.js');
  const warnings: unknown[][] = [];
  const warn = mock.method(logger, 'warn', (...args: unknown[]) => { warnings.push(args); });
  try {
    fetchMock.mock.mockImplementation(async () => {
      throw new TypeError('mock transport error ' + FAKE_KEY + ' ' + PROMPT);
    });
    assert.equal(await generateRiskNote(PROMPT), null);
    fetchMock.mock.mockImplementation(async () => response({ error: { message: PROMPT + ' private provider body' } }, 403));
    assert.equal(await generateRiskNote(PROMPT), null);
    assert.equal(warnings.length, 2);
    const log = JSON.stringify(warnings);
    assert.ok(!log.includes(FAKE_KEY));
    assert.ok(!log.includes(PROMPT));
    assert.ok(!log.includes('private provider body'));
  } finally { warn.mock.restore(); }
});
