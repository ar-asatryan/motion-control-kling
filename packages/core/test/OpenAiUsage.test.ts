import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { OpenAiCreditSource, formatUsd, OPENAI_BALANCE_NOTE } from '../src/services/credits/OpenAiCreditSource.js';
import { OpenAiUsageLedger, USAGE_HISTORY_LIMIT, estimateCost, priceFor, tokenUsageFrom } from '../src/services/openai/OpenAiUsageLedger.js';

const dirs: string[] = [];
after(async () => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
async function tempFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vmc-usage-'));
  dirs.push(dir);
  return OpenAiUsageLedger.fileIn(dir);
}

const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-12, `${a} ≈ ${b}`);

describe('OpenAI cost', () => {
  it('prices fresh, cached and output tokens per model', () => {
    const u = { promptTokens: 1_000_000, cachedTokens: 0, completionTokens: 1_000_000 };
    close(estimateCost('gpt-5.5', u), 35);
    close(estimateCost('gpt-5.4', u), 17.5);
    close(estimateCost('gpt-5.4-mini', u), 5.25);
    close(estimateCost('gpt-5', u), 11.25);
    close(estimateCost('gpt-5-mini', u), 2.25);
    // 400 fresh + 600 cached input, 100 output on gpt-5.5.
    close(estimateCost('gpt-5.5', { promptTokens: 1000, cachedTokens: 600, completionTokens: 100 }), (400 * 5 + 600 * 0.5 + 100 * 30) / 1e6);
  });

  it('accepts dated snapshots and leaves unknown models unpriced', () => {
    assert.ok(priceFor('gpt-5.5-2026-03-05'));
    assert.equal(priceFor('gpt-5.5-pro'), undefined);
    assert.equal(estimateCost('o9-ultra', { promptTokens: 10, cachedTokens: 0, completionTokens: 10 }), null);
  });

  it('reads OpenAI usage objects defensively', () => {
    assert.deepEqual(tokenUsageFrom({ prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } }), { promptTokens: 12, cachedTokens: 4, completionTokens: 5 });
    assert.deepEqual(tokenUsageFrom(undefined), { promptTokens: 0, cachedTokens: 0, completionTokens: 0 });
  });

  it('formats dollars with 2 decimals, 4 under a cent', () => {
    assert.equal(formatUsd(0), '$0.00');
    assert.equal(formatUsd(0.0412), '$0.04');
    assert.equal(formatUsd(0.00312), '$0.0031');
    assert.equal(formatUsd(12.5), '$12.50');
  });
});

describe('OpenAiUsageLedger', () => {
  it('persists entries and summarises session, today and the last 30 days', async () => {
    const file = await tempFile();
    const now = new Date(2026, 10, 13, 15, 0, 0).getTime();
    const day = 24 * 3600_000;
    // Older history written by an earlier run (one entry from before cachedTokens/kind existed).
    await writeFile(
      file,
      JSON.stringify({
        entries: [
          { at: now - 40 * day, model: 'gpt-5.5', kind: 'video', promptTokens: 1000, cachedTokens: 0, completionTokens: 1000, costUsd: 0.035 },
          { at: now - 3 * day, model: 'gpt-5.5', promptTokens: 1000, completionTokens: 100, costUsd: 0.008 },
          { garbage: true },
        ],
      }),
    );
    const ledger = new OpenAiUsageLedger(file, undefined, now - 60_000);
    await ledger.load();
    assert.equal(ledger.size, 2);

    let events = 0;
    ledger.on('recorded', () => events++);
    await ledger.record({ model: 'gpt-5.5', kind: 'location', usage: { promptTokens: 2000, cachedTokens: 1000, completionTokens: 500 }, at: now });
    await ledger.record({ model: 'mystery-model', kind: 'video', usage: { promptTokens: 100, cachedTokens: 0, completionTokens: 50 }, at: now });
    assert.equal(events, 2);

    const s = ledger.summary(now);
    const todayCost = (1000 * 5 + 1000 * 0.5 + 500 * 30) / 1e6;
    assert.equal(s.session.requests, 2);
    assert.equal(s.session.unpricedRequests, 1);
    close(s.session.costUsd, todayCost);
    assert.equal(s.today.requests, 2);
    assert.equal(s.last30Days.requests, 3);
    close(s.last30Days.costUsd, todayCost + 0.008);
    assert.equal(s.last30Days.promptTokens, 3100);

    // Survives a restart; the new session starts empty.
    const saved = JSON.parse(await readFile(file, 'utf8')) as { entries: unknown[] };
    assert.equal(saved.entries.length, 4);
    const reopened = new OpenAiUsageLedger(file, undefined, now + 1);
    await reopened.load();
    assert.equal(reopened.summary(now + 2).session.requests, 0);
    assert.equal(reopened.summary(now + 2).last30Days.requests, 3);
  });

  it('keeps only the most recent entries', async () => {
    const ledger = new OpenAiUsageLedger(await tempFile());
    const usage = { promptTokens: 1, cachedTokens: 0, completionTokens: 1 };
    for (let i = 0; i < USAGE_HISTORY_LIMIT + 5; i++) void ledger.record({ model: 'gpt-5', kind: 'video', usage, at: i });
    await ledger.record({ model: 'gpt-5', kind: 'video', usage, at: 1e15 });
    assert.equal(ledger.size, USAGE_HISTORY_LIMIT);
  });

  it('starts empty when the file is unreadable', async () => {
    const file = await tempFile();
    await writeFile(file, '{ not json');
    const ledger = new OpenAiUsageLedger(file);
    await ledger.load();
    assert.equal(ledger.size, 0);
  });
});

describe('OpenAiCreditSource', () => {
  it('reports dollars spent with an unknown balance and a token breakdown', async () => {
    const ledger = new OpenAiUsageLedger(await tempFile(), undefined, 0);
    await ledger.record({ model: 'gpt-5.5', kind: 'video', usage: { promptTokens: 1500, cachedTokens: 500, completionTokens: 400 } });
    let configured = true;
    const source = new OpenAiCreditSource(ledger, () => configured, () => 'gpt-5.5');
    assert.equal(source.isConfigured, true);
    const reading = await source.read();
    assert.equal(reading.remaining, null);
    assert.equal(reading.message, OPENAI_BALANCE_NOTE);
    const cost = (1000 * 5 + 500 * 0.5 + 400 * 30) / 1e6;
    assert.equal(reading.spent.last30Days, Math.round(cost * 10_000) / 10_000);
    assert.equal(reading.spent.today, reading.spent.last30Days);
    assert.equal(reading.limits[0]!.value, '1 request · 1.9K tokens');
    assert.match(reading.limits[0]!.hint!, /1\.5K input \(500 cached\) · 400 output/);
    assert.equal(reading.limits[1]!.value, 'gpt-5.5');
    configured = false;
    assert.equal(source.isConfigured, false);
  });
});
