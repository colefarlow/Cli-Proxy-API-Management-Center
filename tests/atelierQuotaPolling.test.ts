import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import i18n from '@/i18n';
import {
  atelierClaudeIdentity,
  createAtelierClaudeReader,
  sanitizeClaudeUsageResets,
} from '@/features/atelier/quotaPolling';

const file = (name: string) => ({
  name,
  type: 'claude',
  provider: 'claude',
  authIndex: `${name}-index`,
  email: `${name}@example.test`,
  modified: 1,
});

const usage = (used = 20, reset = '2026-12-12T00:00:00Z') => ({
  five_hour: { utilization: used, resets_at: reset },
  seven_day: { utilization: used, resets_at: reset },
});

const response = (statusCode: number, body: unknown, header: unknown = {}) => ({
  status_code: statusCode,
  body: JSON.stringify(body),
  header,
});

const context = (post: (url: string, body?: unknown) => Promise<unknown>) => ({
  connection: { post },
  current: () => true,
  identityCurrent: () => true,
  t: i18n.t,
});

describe('Atelier layout Claude reader', () => {
  test('serializes different accounts and deduplicates one identity in flight', async () => {
    const reader = createAtelierClaudeReader();
    let active = 0;
    let maxActive = 0;
    let requests = 0;
    const post = async () => {
      requests += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return response(200, usage());
    };
    const first = reader.read(file('one'), context(post));
    expect(reader.read(file('one'), context(post))).toBe(first);
    const second = reader.read(file('two'), context(post));
    expect((await first).status).toBe('success');
    expect((await second).status).toBe('success');
    expect(requests).toBe(2);
    expect(maxActive).toBe(1);
  });

  test('checks host and file identity before every queued dispatch', async () => {
    const reader = createAtelierClaudeReader();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let current = true;
    let requests = 0;
    const post = async () => {
      requests += 1;
      await gate;
      return response(200, usage());
    };
    const first = reader.read(file('first'), { ...context(post), current: () => current });
    const second = reader.read(file('queued'), { ...context(post), current: () => current });
    while (requests === 0) await Promise.resolve();
    current = false;
    release();
    expect((await first).status).toBe('stale');
    expect((await second).status).toBe('stale');
    expect(requests).toBe(1);
  });

  test('fails closed before dispatch when the card identity is no longer current', async () => {
    const reader = createAtelierClaudeReader();
    let requests = 0;
    const result = await reader.read(file('stale'), {
      ...context(async () => {
        requests += 1;
        return response(200, usage());
      }),
      identityCurrent: () => false,
    });
    expect(result.status).toBe('stale');
    expect(requests).toBe(0);
  });

  test('honors Retry-After without another request', async () => {
    const reader = createAtelierClaudeReader();
    let requests = 0;
    const account = file('limited');
    const post = async () => {
      requests += 1;
      return response(429, {}, { 'Retry-After': ['600'] });
    };
    expect((await reader.read(account, context(post))).status).toBe('error');
    expect((await reader.read(account, context(post))).status).toBe('backoff');
    expect(requests).toBe(1);
  });

  test('isolates invalid reset dates instead of throwing', async () => {
    expect(sanitizeClaudeUsageResets(usage(20, '1e20')).seven_day).toMatchObject({
      resets_at: null,
    });
    const result = await createAtelierClaudeReader().read(
      file('invalid-reset'),
      context(async () => response(200, usage(20, '1e20')))
    );
    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('missing success');
    expect(result.quota.weekly).toEqual({ remaining: 80, resetsAt: null });
    expect(result.card.windows.every((window) => window.resetAtMs == null)).toBe(true);
  });

  test('scopes identity to host-provided credential metadata', () => {
    expect(atelierClaudeIdentity(file('account'))).not.toBe(
      atelierClaudeIdentity({ ...file('account'), email: 'replacement@example.test' })
    );
  });

  test('keeps the background payload inside Atelier and renders it directly on Accounts', () => {
    const snapshot = readFileSync(
      new URL('../src/features/atelier/useAtelierSnapshot.ts', import.meta.url),
      'utf8'
    );
    const accounts = readFileSync(
      new URL('../src/features/authFiles/AuthFilesPage.tsx', import.meta.url),
      'utf8'
    );
    const quotaHost = readFileSync(
      new URL('../src/features/authFiles/components/AuthFileQuotaSection.tsx', import.meta.url),
      'utf8'
    );
    expect(snapshot).not.toContain('useQuotaStore');
    expect(snapshot).toContain('createAtelierClaudeReader');
    expect(snapshot).toContain('captureQuotaCacheGeneration(file.name)');
    expect(snapshot).toContain('identityCurrent: () => identityCurrent(file)');
    expect(accounts).toContain('atelierClaudeQuota=');
    expect(quotaHost).toContain('onAtelierClaudeRefresh');
    expect(quotaHost).toContain(
      'const quota = usesAtelierClaudeReading ? atelierClaudeQuota : storedQuota;'
    );
  });
});
