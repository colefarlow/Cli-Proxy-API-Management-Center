import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  mergeQuotaPollResult,
  pollAccountQuotas,
  quotaTargetKey,
  readyQuotaPollTargets,
  type QuotaPollTarget,
} from '@/features/atelier/quotaPolling';

const claude = (name: string): QuotaPollTarget => ({
  name,
  provider: 'claude',
  authIndex: `${name}-index`,
  fileGeneration: 0,
  credentialIdentity: 'claude\0current@example.test\0',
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

  test('timestamps each successful response when that account returns', async () => {
    const times = [Date.parse('2026-12-05T00:00:01Z'), Date.parse('2026-12-05T00:00:09Z')];
    const result = await pollAccountQuotas(
      [claude('first.json'), claude('second.json')],
      async () => ok(),
      {
        spacingMs: 0,
        rateLimitBackoffMs: 300000,
        sleep: async () => {},
        now: () => times.shift() ?? 0,
      }
    );
    expect(result.successes.map((entry) => entry.observedAt)).toEqual([
      '2026-12-05T00:00:01.000Z',
      '2026-12-05T00:00:09.000Z',
    ]);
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
      expect.objectContaining({
        name: 'limited.json',
        statusCode: 429,
        retryAtMs: Date.parse('2026-12-05T00:05:00Z'),
      }),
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
      expect.objectContaining({
        name: 'limited.json',
        statusCode: 429,
        retryAtMs: Date.parse('2026-12-05T00:10:00Z'),
      }),
    ]);
    expect(
      readyQuotaPollTargets(
        [claude('limited.json')],
        { [quotaTargetKey(claude('limited.json'))]: Date.parse('2026-12-05T00:10:00Z') },
        Date.parse('2026-12-05T00:05:00Z')
      )
    ).toEqual([]);
    expect(
      readyQuotaPollTargets(
        [claude('limited.json')],
        { [quotaTargetKey(claude('limited.json'))]: Date.parse('2026-12-05T00:10:00Z') },
        Date.parse('2026-12-05T00:10:00Z')
      )
    ).toEqual([claude('limited.json')]);
  });

  test('keeps an identity-bound first 429 visible while Retry-After skips the next poll', () => {
    const target = claude('first-failure.json');
    const first = mergeQuotaPollResult(
      {},
      [target],
      {
        successes: [],
        failures: [
          {
            ...target,
            statusCode: 429,
            retryAtMs: 1000,
            checkedAt: '2026-12-05T00:00:00Z',
          },
        ],
        aborted: false,
      },
      7
    );
    const key = quotaTargetKey(target);
    expect(first[key]).toMatchObject({
      weekly: null,
      short: null,
      error: true,
      authIndex: target.authIndex,
      connectionRevision: 7,
    });

    const skipped = mergeQuotaPollResult(
      first,
      [target],
      { successes: [], failures: [], aborted: false },
      7
    );
    expect(skipped[key]).toEqual(first[key]);
  });

  test('treats malformed successful Claude bodies as failures', async () => {
    for (const body of [null, {}]) {
      const result = await pollAccountQuotas(
        [claude('malformed.json')],
        async () => ({ statusCode: 200, body }),
        { spacingMs: 0, rateLimitBackoffMs: 300000, sleep: async () => {} }
      );
      expect(result.successes).toEqual([]);
      expect(result.failures).toEqual([
        expect.objectContaining({ name: 'malformed.json', statusCode: 200 }),
      ]);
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
    const kept = claude('kept.json');
    const removed = claude('removed.json');
    const previousQuota = {
      [quotaTargetKey(kept)]: {
        weekly: { remaining: 80, resetsAt: '2026-12-12T00:00:00Z' },
        short: { remaining: 70, resetsAt: '2026-12-06T00:00:00Z' },
        error: false,
        provider: 'claude' as const,
        authIndex: kept.authIndex,
        connectionRevision: 7,
        fileGeneration: 0,
        credentialIdentity: kept.credentialIdentity,
        checkedAt: '2026-12-05T00:00:00Z',
        observedAt: '2026-12-05T00:00:00Z',
      },
      [quotaTargetKey(removed)]: {
        weekly: { remaining: 10, resetsAt: null },
        short: null,
        error: false,
        provider: 'claude' as const,
        authIndex: removed.authIndex,
        connectionRevision: 7,
        fileGeneration: 0,
        credentialIdentity: removed.credentialIdentity,
        checkedAt: '2026-12-05T00:00:00Z',
        observedAt: '2026-12-05T00:00:00Z',
      },
    };
    const added = claude('new.json');

    const merged = mergeQuotaPollResult(
      previousQuota,
      [kept, added],
      {
        successes: [
          {
            ...added,
            payload: ok(30).body,
            observedAt: '2026-12-05T01:00:00Z',
          },
        ],
        failures: [{ ...kept, statusCode: 503, checkedAt: '2026-12-05T01:00:00Z' }],
        aborted: false,
      },
      7
    );

    expect(merged[quotaTargetKey(kept)]).toMatchObject({ error: true });
    expect(merged[quotaTargetKey(added)]).toMatchObject({
      error: false,
      observedAt: '2026-12-05T01:00:00Z',
    });
    expect(merged).not.toHaveProperty(quotaTargetKey(removed));
  });

  test('shared Accounts has no Atelier context dependency and requests use the target auth index', () => {
    const accounts = readFileSync(
      new URL('../src/features/authFiles/AuthFilesPage.tsx', import.meta.url),
      'utf8'
    );
    const snapshot = readFileSync(
      new URL('../src/features/atelier/useAtelierSnapshot.ts', import.meta.url),
      'utf8'
    );
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    const quotaPage = readFileSync(
      new URL('../src/features/quota/QuotaPage.tsx', import.meta.url),
      'utf8'
    );
    const batchLoader = readFileSync(
      new URL('../src/features/quota/hooks/useQuotaBatchLoader.ts', import.meta.url),
      'utf8'
    );
    expect(accounts).not.toContain('useAtelier');
    expect(snapshot).not.toContain('fileByName');
    expect(snapshot).toContain('auth_index: target.authIndex');
    expect(app).toContain('const snapshot = useAtelierSnapshot()');
    expect(app).toContain('<MainLayout snapshot={snapshot} />');
    expect(quotaPage).toContain('isClaudeQuotaStateCurrent');
    expect(quotaPage).toContain('const status = getQuota(entry)?.status');
    expect(batchLoader).toContain('const checkedAt = new Date().toISOString()');
    expect(batchLoader).toContain('const checkedSequence = nextQuotaObservationSequence()');
    expect(batchLoader).toContain('result.checkedAt');
    expect(batchLoader).toContain('result.checkedSequence');
  });
});
