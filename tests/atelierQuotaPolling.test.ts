import { describe, expect, test } from 'bun:test';
import {
  mergeQuotaPollResult,
  pollAccountQuotas,
  readyQuotaPollTargets,
  type QuotaPollTarget,
} from '@/features/atelier/quotaPolling';

const claude = (name: string): QuotaPollTarget => ({
  name,
  provider: 'claude',
  authIndex: `${name}-index`,
});
const ok = (utilization = 25) => ({
  statusCode: 200,
  body: {
    five_hour: { utilization, resets_at: '2026-12-06T00:00:00Z' },
    seven_day: { utilization, resets_at: '2026-12-12T00:00:00Z' },
  },
});

describe('Atelier account quota polling', () => {
  test('paces account reads and never overlaps them', async () => {
    const sleeps: number[] = [];
    let active = 0;
    let maxActive = 0;
    const result = await pollAccountQuotas(
      [claude('one.json'), claude('two.json'), claude('three.json')],
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return ok();
      },
      { spacingMs: 250, rateLimitBackoffMs: 300000, sleep: async (ms) => void sleeps.push(ms) }
    );

    expect(result.successes.map((entry) => entry.name)).toEqual([
      'one.json',
      'two.json',
      'three.json',
    ]);
    expect(maxActive).toBe(1);
    expect(sleeps).toEqual([250, 250]);
  });

  test('backs off a 429 until a later poll without retrying in the same cycle', async () => {
    let calls = 0;
    const result = await pollAccountQuotas(
      [claude('limited.json')],
      async () => {
        calls += 1;
        return { statusCode: 429, body: {} };
      },
      {
        spacingMs: 250,
        rateLimitBackoffMs: 300000,
        sleep: async () => {},
        now: () => Date.parse('2026-12-05T00:00:00Z'),
      }
    );
    expect(calls).toBe(1);
    expect(result.failures).toEqual([
      {
        name: 'limited.json',
        statusCode: 429,
        retryAtMs: Date.parse('2026-12-05T00:05:00Z'),
      },
    ]);
  });

  test('honors Retry-After across later scheduled polls without an in-cycle retry storm', async () => {
    let calls = 0;
    const result = await pollAccountQuotas(
      [claude('limited.json')],
      async () => {
        calls += 1;
        return { statusCode: 429, body: {}, headers: { 'Retry-After': ['600'] } };
      },
      {
        spacingMs: 0,
        rateLimitBackoffMs: 300000,
        sleep: async () => {},
        now: () => Date.parse('2026-12-05T00:00:00Z'),
      }
    );
    expect(calls).toBe(1);
    expect(result.failures).toEqual([
      {
        name: 'limited.json',
        statusCode: 429,
        retryAtMs: Date.parse('2026-12-05T00:10:00Z'),
      },
    ]);
    expect(
      readyQuotaPollTargets(
        [claude('limited.json')],
        { 'limited.json-index': Date.parse('2026-12-05T00:10:00Z') },
        Date.parse('2026-12-05T00:05:00Z')
      )
    ).toEqual([]);
    expect(
      readyQuotaPollTargets(
        [claude('limited.json')],
        { 'limited.json-index': Date.parse('2026-12-05T00:10:00Z') },
        Date.parse('2026-12-05T00:10:00Z')
      )
    ).toEqual([claude('limited.json')]);
  });

  test('keeps an identity-bound first 429 visible while Retry-After skips the next poll', () => {
    const target = claude('first-failure.json');
    const first = mergeQuotaPollResult(
      {},
      {},
      [target],
      {
        successes: [],
        failures: [{ name: target.name, statusCode: 429, retryAtMs: 1000 }],
        aborted: false,
      },
      '2026-12-05T00:00:00Z',
      7
    );
    expect(first.quotas[target.name]).toEqual({ weekly: null, short: null, error: true });
    expect(first.claudeUsage[target.name]).toEqual({
      payload: null,
      observedAt: null,
      authIndex: target.authIndex,
      connectionRevision: 7,
    });

    const skipped = mergeQuotaPollResult(
      first.quotas,
      first.claudeUsage,
      [target],
      { successes: [], failures: [], aborted: false },
      '2026-12-05T00:05:00Z',
      7
    );
    expect(skipped.quotas[target.name]).toEqual(first.quotas[target.name]);
    expect(skipped.claudeUsage[target.name]).toEqual(first.claudeUsage[target.name]);
  });

  test('treats malformed successful Claude bodies as failures', async () => {
    for (const body of [null, {}]) {
      const result = await pollAccountQuotas(
        [claude('malformed.json')],
        async () => ({ statusCode: 200, body }),
        { spacingMs: 0, rateLimitBackoffMs: 300000, sleep: async () => {} }
      );
      expect(result.successes).toEqual([]);
      expect(result.failures).toEqual([{ name: 'malformed.json', statusCode: 200 }]);
    }
  });

  test('stops at a host boundary before starting another account read', async () => {
    let current = true;
    let calls = 0;
    const result = await pollAccountQuotas(
      [claude('old-host.json'), claude('never-read.json')],
      async () => {
        calls += 1;
        current = false;
        return ok();
      },
      {
        spacingMs: 0,
        rateLimitBackoffMs: 300000,
        sleep: async () => {},
        isCurrent: () => current,
      }
    );

    expect(calls).toBe(1);
    expect(result.aborted).toBe(true);
  });

  test('retains last-good values on transient failures and prunes removed accounts', () => {
    const previousQuota = {
      'kept.json': {
        weekly: { remaining: 80, resetsAt: '2026-12-12T00:00:00Z' },
        short: { remaining: 70, resetsAt: '2026-12-06T00:00:00Z' },
        error: false,
      },
      'removed.json': {
        weekly: { remaining: 10, resetsAt: null },
        short: null,
        error: false,
      },
    };
    const previousUsage = {
      'kept.json': {
        payload: ok(20).body,
        observedAt: '2026-12-05T00:00:00Z',
        authIndex: 'kept.json-index',
        connectionRevision: 7,
      },
      'removed.json': {
        payload: ok(90).body,
        observedAt: '2026-12-05T00:00:00Z',
        authIndex: 'removed.json-index',
        connectionRevision: 7,
      },
    };

    const merged = mergeQuotaPollResult(
      previousQuota,
      previousUsage,
      [claude('kept.json'), claude('new.json')],
      {
        successes: [
          {
            name: 'new.json',
            provider: 'claude',
            authIndex: 'new.json-index',
            payload: ok(30).body,
          },
        ],
        failures: [{ name: 'kept.json', statusCode: 503 }],
        aborted: false,
      },
      '2026-12-05T01:00:00Z',
      7
    );

    expect(merged.quotas['kept.json']).toEqual({ ...previousQuota['kept.json'], error: true });
    expect(merged.claudeUsage['kept.json']).toEqual(previousUsage['kept.json']);
    expect(merged.quotas['new.json']).toMatchObject({ error: false });
    expect(merged.claudeUsage['new.json'].observedAt).toBe('2026-12-05T01:00:00Z');
    expect(merged.claudeUsage['new.json']).toMatchObject({
      authIndex: 'new.json-index',
      connectionRevision: 7,
    });
    expect(merged.quotas).not.toHaveProperty('removed.json');
    expect(merged.claudeUsage).not.toHaveProperty('removed.json');
  });
});
