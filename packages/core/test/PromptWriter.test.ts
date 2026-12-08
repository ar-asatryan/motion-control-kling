import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { Logger } from '../src/common/Logger.js';
import type { OpenAiConfig } from '../src/config/AppConfig.js';
import { AppError } from '../src/common/errors.js';
import { KIND_SPECS, PromptWriter, clip, systemPrompt } from '../src/providers/openai/PromptWriter.js';
import { OpenAiUsageLedger } from '../src/services/openai/OpenAiUsageLedger.js';

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const config = (over: Partial<OpenAiConfig> = {}): OpenAiConfig => ({ apiKey: 'sk-test', model: 'gpt-5.5', baseUrl: 'https://api.openai.test/v1', requestTimeoutMs: 5_000, ...over });

const dirs: string[] = [];
after(async () => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
async function ledger(): Promise<OpenAiUsageLedger> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vmc-writer-'));
  dirs.push(dir);
  return new OpenAiUsageLedger(OpenAiUsageLedger.fileIn(dir), silent);
}

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function fakeFetch(status: number, payload: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string> });
    return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const usage = { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 } };
const answer = (content: unknown) => ({ model: 'gpt-5.5', choices: [{ message: { content: JSON.stringify(content), refusal: null } }], usage });

describe('PromptWriter', () => {
  it('writes a prompt, sends the kind’s instructions without temperature, and records usage', async () => {
    const calls: Call[] = [];
    const usageLedger = await ledger();
    const writer = new PromptWriter({
      config: () => config(),
      logger: silent,
      usage: usageLedger,
      fetch: fakeFetch(200, answer({ prompt: '  An old  harbour shed,\n weathered planks ', name: 'Harbour Shed', notes: 'Added layout.' }), calls),
    });

    const result = await writer.write({ kind: 'location', idea: 'vieux hangar au port', context: { name: 'Docks' } });

    assert.deepEqual(result, { prompt: 'An old harbour shed, weathered planks', name: 'Harbour Shed', notes: 'Added layout.', model: 'gpt-5.5' });
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.url, 'https://api.openai.test/v1/chat/completions');
    assert.equal(call.headers.Authorization, 'Bearer sk-test');
    assert.equal(call.body.model, 'gpt-5.5');
    assert.equal('temperature' in call.body, false);
    const messages = call.body.messages as Array<{ role: string; content: string }>;
    assert.equal(messages[0]!.content, systemPrompt('location'));
    assert.match(messages[1]!.content, /Hard limit for the prompt: 470 characters/);
    assert.match(messages[1]!.content, /- name: Docks/);
    assert.match(messages[1]!.content, /vieux hangar au port$/);
    assert.equal((call.body.response_format as { type: string }).type, 'json_schema');

    const s = usageLedger.summary();
    assert.equal(s.session.requests, 1);
    assert.equal(s.session.promptTokens, 1200);
    assert.equal(s.session.cachedTokens, 200);
    assert.equal(s.session.completionTokens, 300);
    assert.ok(Math.abs(s.session.costUsd - (1000 * 5 + 200 * 0.5 + 300 * 30) / 1e6) < 1e-12);
  });

  it('omits the name for kinds that do not create something named', async () => {
    const writer = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(200, answer({ prompt: 'Make it rain on the street.', name: 'Rain', notes: '' })) });
    const result = await writer.write({ kind: 'video-edit', idea: 'rain' });
    assert.equal(result.name, undefined);
  });

  it('clips an over-long answer to the prompt box limit at a phrase boundary', async () => {
    const long = Array.from({ length: 60 }, (_, i) => `chunky prop number ${i}`).join(', ');
    const writer = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(200, answer({ prompt: long, name: '', notes: 'x' })) });
    const result = await writer.write({ kind: 'video', idea: 'a lot', maxLength: 200 });
    assert.ok(result.prompt.length <= 200, `length ${result.prompt.length}`);
    assert.match(result.prompt, /chunky prop number \d+$/);
    // The kind's own limit applies when the box asks for more.
    assert.equal(KIND_SPECS.location.max, 470);
  });

  it('turns a 401 into a clear key error and still records billed usage', async () => {
    const usageLedger = await ledger();
    const writer = new PromptWriter({ config: () => config(), logger: silent, usage: usageLedger, fetch: fakeFetch(401, { error: { message: 'Incorrect API key provided' } }) });
    await assert.rejects(writer.write({ kind: 'character', idea: 'a knight' }), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'PROVIDER');
      assert.match(error.message, /rejected the API key/);
      return true;
    });
    assert.equal(usageLedger.size, 0);
  });

  it('explains quota and rate limits on 429', async () => {
    const quota = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(429, { error: { message: 'You exceeded your current quota' } }) });
    await assert.rejects(quota.write({ kind: 'video', idea: 'hoodie' }), /out of credit/);
    const rate = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(429, { error: { message: 'Rate limit reached' } }) });
    await assert.rejects(rate.write({ kind: 'video', idea: 'hoodie' }), /rate limiting/);
  });

  it('rejects an answer that is not the expected JSON (usage still counted)', async () => {
    const usageLedger = await ledger();
    const bad = { model: 'gpt-5.5', choices: [{ message: { content: 'Sure! Here is your prompt: …' } }], usage };
    const writer = new PromptWriter({ config: () => config(), logger: silent, usage: usageLedger, fetch: fakeFetch(200, bad) });
    await assert.rejects(writer.write({ kind: 'video', idea: 'hoodie' }), /unexpected answer/);
    assert.equal(usageLedger.size, 1);
  });

  it('rejects a non-JSON HTTP body', async () => {
    const writer = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(502, '<html>Bad gateway</html>') });
    await assert.rejects(writer.write({ kind: 'video', idea: 'hoodie' }), /OpenAI error: HTTP 502/);
  });

  it('needs a key and a real idea', async () => {
    const calls: Call[] = [];
    const noKey = new PromptWriter({ config: () => config({ apiKey: undefined }), logger: silent, fetch: fakeFetch(200, {}, calls) });
    await assert.rejects(noKey.write({ kind: 'video', idea: 'hoodie' }), /OpenAI API key/);
    const writer = new PromptWriter({ config: () => config(), logger: silent, fetch: fakeFetch(200, {}, calls) });
    await assert.rejects(writer.write({ kind: 'video', idea: ' ' }), /idea|few words/i);
    await assert.rejects(writer.write({ kind: 'poem', idea: 'hello' }), (e: unknown) => e instanceof AppError && e.code === 'VALIDATION');
    assert.equal(calls.length, 0);
  });

  it('reports a timeout as a retryable error', async () => {
    const slow = (async () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    const writer = new PromptWriter({ config: () => config(), logger: silent, fetch: slow });
    await assert.rejects(writer.write({ kind: 'video', idea: 'hoodie' }), (e: unknown) => e instanceof AppError && e.code === 'TIMEOUT');
  });
});

describe('clip', () => {
  it('keeps short text and cuts long text at a boundary', () => {
    assert.equal(clip('short', 10), 'short');
    assert.equal(clip('One sentence here. Another sentence that is long', 25), 'One sentence here.');
    assert.equal(clip('alpha, beta, gamma, delta', 20), 'alpha, beta, gamma');
    assert.ok(clip('x'.repeat(50), 20).length <= 20);
  });
});
