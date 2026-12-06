import { describe, expect, test } from 'bun:test';
import i18n from '@/i18n';
import {
  beginClaudeFileListRead,
  checkClaudeQuota,
  registerClaudeQuotaFiles,
} from '@/features/quota/claudeQuotaCoordinator';
import { apiClient } from '@/services/api/client';
import { useQuotaStore } from '@/stores';
import type { ClaudeQuotaData } from '@/features/quota/providers/claude/data';
import { getQuotaCacheKey } from '@/utils/quota/identity';

const file = (name: string, email = `${name}@example.test`, modified = 1) => ({
  name,
  type: 'claude',
  provider: 'claude',
  authIndex: `${name}-index`,
  email,
  modified,
});

const data = (usedPercent: number, planType: string | null = null): ClaudeQuotaData => ({
  windows: [
    {
      id: 'weekly',
      label: 'Weekly',
      usedPercent,
      resetLabel: '',
      periodHours: 168,
    },
  ],
  extraUsage: null,
  dollarWindows: [],
  observedAt: new Date().toISOString(),
  planType,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

describe('shared Claude quota coordinator', () => {
  test('only the latest started attempt can publish for an identity', async () => {
    const account = file('latest');
    useQuotaStore.getState().clearQuotaCache();
    registerClaudeQuotaFiles([account], apiClient.getConnectionRevision());
    const first = deferred<ClaudeQuotaData>();
    const second = deferred<ClaudeQuotaData>();
    const firstRun = checkClaudeQuota(account, i18n.t, { fetchQuota: () => first.promise });
    const secondRun = checkClaudeQuota(account, i18n.t, { fetchQuota: () => second.promise });

    first.resolve(data(10));
    expect((await firstRun).status).toBe('stale');
    second.resolve(data(30));
    expect((await secondRun).status).toBe('success');
    expect(
      useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)].windows[0].usedPercent
    ).toBe(30);
  });

  test('a delayed older failure cannot move a successful retry backwards', async () => {
    const account = file('retry');
    useQuotaStore.getState().clearQuotaCache();
    registerClaudeQuotaFiles([account], apiClient.getConnectionRevision());
    const oldFailure = deferred<ClaudeQuotaData>();
    const firstRun = checkClaudeQuota(account, i18n.t, { fetchQuota: () => oldFailure.promise });
    const retry = await checkClaudeQuota(account, i18n.t, {
      fetchQuota: async () => data(35),
    });
    expect(retry.status).toBe('success');
    oldFailure.reject(new Error('old failure'));
    expect((await firstRun).status).toBe('stale');
    expect(useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)]).toMatchObject({
      status: 'success',
      refreshing: false,
    });
    expect(
      useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)].windows[0].usedPercent
    ).toBe(35);
  });

  test('loading stays separate and a latest failure keeps last-good data stale', async () => {
    const account = file('stale');
    useQuotaStore.getState().clearQuotaCache();
    registerClaudeQuotaFiles([account], apiClient.getConnectionRevision());
    await checkClaudeQuota(account, i18n.t, { fetchQuota: async () => data(15, 'plan_max20') });
    const pending = deferred<ClaudeQuotaData>();
    const run = checkClaudeQuota(account, i18n.t, { fetchQuota: () => pending.promise });
    const loading = useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)];
    expect(loading).toMatchObject({ status: 'success', refreshing: true, planType: 'plan_max20' });

    pending.reject(Object.assign(new Error('rate limited'), { status: 429 }));
    expect((await run).status).toBe('error');
    expect(useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)]).toMatchObject({
      status: 'error',
      stale: true,
      refreshing: false,
      planType: 'plan_max20',
    });
    expect(
      useQuotaStore.getState().claudeQuota[getQuotaCacheKey(account)].windows[0].usedPercent
    ).toBe(15);
  });

  test('a registered replacement clears old money and refuses the old card', async () => {
    const oldAccount = file('replacement', 'old@example.test');
    const replacement = file('replacement', 'new@example.test');
    useQuotaStore.getState().clearQuotaCache();
    registerClaudeQuotaFiles([oldAccount], apiClient.getConnectionRevision());
    await checkClaudeQuota(oldAccount, i18n.t, { fetchQuota: async () => data(10) });
    registerClaudeQuotaFiles([replacement], apiClient.getConnectionRevision());
    expect(useQuotaStore.getState().claudeQuota[getQuotaCacheKey(oldAccount)]).toBeUndefined();

    let oldRequests = 0;
    expect(
      (
        await checkClaudeQuota(oldAccount, i18n.t, {
          fetchQuota: async () => {
            oldRequests += 1;
            return data(90);
          },
        })
      ).status
    ).toBe('stale');
    expect(oldRequests).toBe(0);
  });

  test('metadata fallback distinguishes replacements without email or project', async () => {
    const oldAccount = { ...file('anonymous', '', 1), email: undefined };
    const replacement = { ...oldAccount, modified: 2 };
    useQuotaStore.getState().clearQuotaCache();
    registerClaudeQuotaFiles([oldAccount], apiClient.getConnectionRevision());
    await checkClaudeQuota(oldAccount, i18n.t, { fetchQuota: async () => data(25) });
    registerClaudeQuotaFiles([replacement], apiClient.getConnectionRevision());
    expect(useQuotaStore.getState().claudeQuota[getQuotaCacheKey(oldAccount)]).toBeUndefined();
  });

  test('an older file-list response cannot restore a replaced identity', () => {
    const revision = apiClient.getConnectionRevision();
    const oldAccount = file('list-race', 'old@example.test');
    const replacement = file('list-race', 'new@example.test');
    const oldList = beginClaudeFileListRead(revision);
    const newList = beginClaudeFileListRead(revision);
    expect(registerClaudeQuotaFiles([replacement], revision, newList)).toBe(true);
    expect(registerClaudeQuotaFiles([oldAccount], revision, oldList)).toBe(false);
  });

  test('scheduled checks honor a reported rate-limit deadline without another request', async () => {
    const account = file('backoff');
    registerClaudeQuotaFiles([account], apiClient.getConnectionRevision());
    let requests = 0;
    const error = Object.assign(new Error('rate limited'), {
      status: 429,
      retryAtMs: Date.now() + 60_000,
    });
    await checkClaudeQuota(account, i18n.t, {
      fetchQuota: async () => {
        requests += 1;
        throw error;
      },
    });
    const skipped = await checkClaudeQuota(account, i18n.t, {
      respectBackoff: true,
      fetchQuota: async () => {
        requests += 1;
        return data(1);
      },
    });
    expect(skipped.status).toBe('backoff');
    expect(requests).toBe(1);
  });
});
