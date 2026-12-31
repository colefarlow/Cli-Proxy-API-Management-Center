import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  codexQuota,
  observedQuota,
  observedQuotaState,
  quotaWindow,
  recommendationChecks,
  summarizeAccounts,
} from '../src/features/atelier/atelierData';

describe('Atelier observations', () => {
  test('desktop host labels use the native Mac computer name without changing route keys', () => {
    const bridge = readFileSync(
      new URL('../native/ProxyAtelier/ProxyBridge.swift', import.meta.url),
      'utf8'
    );
    const windowController = readFileSync(
      new URL('../native/ProxyAtelier/AtelierWindowController.swift', import.meta.url),
      'utf8'
    );
    const layout = readFileSync(
      new URL('../src/features/atelier/AtelierLayout.tsx', import.meta.url),
      'utf8'
    );
    const adapter = readFileSync(
      new URL('../src/services/api/nativeAdapter.ts', import.meta.url),
      'utf8'
    );

    expect(bridge).toContain('SCDynamicStoreCopyComputerName');
    expect(bridge).toContain('Host.current().localizedName');
    expect(bridge).toContain('"Local Mac"');
    expect(windowController).toContain('JSONSerialization.data(withJSONObject: bridge.hostLabels)');
    expect(windowController).toContain(String.raw`hostLabels: \(hostLabelJSON)`);
    expect(layout).toContain("window.proxyAtelier.hostLabels?.macbook || 'Local Mac'");
    expect(layout).toContain("window.proxyAtelier.hostLabels?.linuxbox2 || 'LinuxBox2'");
    expect(adapter).toContain("host: 'macbook' | 'linuxbox2'");
    expect(bridge).toContain('["macbook", "linuxbox2"].contains(selection)');
  });
  test('detects affinity TTL and retry credential-cap drift', () => {
    const checks = recommendationChecks(
      {
        routing: {
          'session-affinity': true,
          'session-affinity-ttl': '1h',
          retry: { 'request-retry': 2, 'max-retry-credentials': 99 },
        },
      },
      [],
      null
    );
    expect(checks.find((check) => check.id === 'affinity')?.state).toBe('off');
    expect(checks.find((check) => check.id === 'retries')?.state).toBe('off');
  });
  test('verifies both supported retry caps and describes the observed cap', () => {
    const retry = (cap: number) =>
      recommendationChecks(
        { routing: { retry: { 'request-retry': 2, 'max-retry-credentials': cap } } },
        [],
        null
      ).find((check) => check.id === 'retries');

    expect(retry(3)).toMatchObject({ state: 'on', value: '2 / 3' });
    expect(retry(4)).toMatchObject({
      state: 'on',
      value: '2 / 4',
      detailKey: 'detail_retries_four',
    });
    expect(retry(0)?.state).toBe('off');
  });
  test('explains a failed helper check with a known reason without changing its cadence', () => {
    const helper = { enabled: true, lastRun: new Date().toISOString(), lastStatus: 'skipped' };
    const priority = (lastReason: string) =>
      recommendationChecks({}, [], { ...helper, lastReason }).find((check) => check.id === 'priority');

    expect(priority('quota_read_failed')).toMatchObject({
      state: 'off',
      value: '15 min',
      noteKey: 'priority_quota_read_failed',
    });
    expect(priority('stale_or_naive_weekly_reset')?.noteKey).toBe('priority_quota_incomplete');
    expect(priority('unexpected_reason')?.noteKey).toBe('priority_run_failed');
    expect(
      recommendationChecks({}, [], { ...helper, lastStatus: 'unchanged' }).find(
        (check) => check.id === 'priority'
      )
    ).toMatchObject({ state: 'on', value: '15 min' });
  });
  test('recognizes a weekly-only Codex window without labeling it five-hour', () => {
    const result = codexQuota({
      primary_window: { limit_window_seconds: 604800, used_percent: 77 },
      secondary_window: null,
    });
    expect(result.weekly?.remaining).toBe(23);
    expect(result.short).toBeNull();
  });
  test('unknown quota is not represented as unused capacity', () => {
    expect(quotaWindow({})).toBeNull();
    expect(quotaWindow({ utilization: '12' })).toBeNull();
    expect(quotaWindow({ utilization: 125 })).toEqual({ remaining: 0, resetsAt: null });
  });
  test('tracks actual account counters without assuming health from failure history', () => {
    const result = summarizeAccounts([
      { name: 'claude-a.json', provider: 'claude', successCount: 12, failureCount: 2 },
      { name: 'codex-a.json', provider: 'codex', successCount: 8, failureCount: 0 },
      { name: 'disabled.json', provider: 'claude', disabled: true, successCount: 3 },
    ]);
    expect(result).toEqual({ active: 2, total: 25, success: 23, failures: 2, successRate: 92 });
  });
  test('marks absent settings unknown and a stopped helper as requiring attention', () => {
    const checks = recommendationChecks({}, [], null);
    expect(checks.every((check) => check.state === 'unknown')).toBe(true);
    const known = recommendationChecks(
      {
        routing: {
          strategy: 'fill-first',
          'session-affinity': true,
          'session-affinity-ttl': '12h',
        },
      },
      [{ name: 'codex-a.json', provider: 'codex', websockets: true }],
      { enabled: false, lastRun: null, lastStatus: null }
    );
    expect(known.find((check) => check.id === 'priority')?.state).toBe('off');
    expect(known.find((check) => check.id === 'affinity')?.state).toBe('on');
    expect(known.find((check) => check.id === 'websockets')?.state).toBe('on');
  });
  test('omits the Codex check only when every active account is known and none is Codex', () => {
    const websockets = (accounts: Parameters<typeof recommendationChecks>[1]) =>
      recommendationChecks({}, accounts, null).find((check) => check.id === 'websockets')?.state;
    const claude = { name: 'a', provider: 'claude' };
    expect(websockets([claude])).toBeUndefined();
    expect(websockets([claude, { name: 'b', provider: 'codex', disabled: true }])).toBeUndefined();
    expect(websockets([claude, { name: 'b', provider: 'codex' }])).toBe('off');
    expect(websockets([claude, { name: 'b' }])).toBe('unknown');
    expect(websockets([{ ...claude, disabled: true }])).toBe('unknown');
    // Missing settings still need attention on a Claude-only host.
    expect(recommendationChecks({}, [claude], null).every((c) => c.state === 'unknown')).toBe(true);
  });
  test('reuses a quota reading only while it is live and for the same account and host', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    const file = { name: 'a', provider: 'claude', authIndex: '1' };
    const short = { remaining: 0, resetsAt: '2026-01-01T13:00:00Z' };
    const weekly = { remaining: 40, resetsAt: '2026-01-01T11:00:00Z' };
    const reading = {
      accounts: [file],
      quotas: { a: { short, weekly, error: false } },
      observedAt: new Date(now - 60_000),
      connectionRevision: 3,
      error: false,
    };
    const live = { short, weekly: null, error: false };
    expect(observedQuota(reading, file, 3, now)).toEqual(live);
    expect(observedQuotaState(live).windows).toMatchObject([
      { id: 'five-hour', usedPercent: 100, resetAtMs: Date.parse(short.resetsAt) },
    ]);
    expect(observedQuota(null, file, 3, now)).toBeNull();
    expect(observedQuota(reading, file, 4, now)).toBeNull();
    expect(observedQuota({ ...reading, error: true }, file, 3, now)).toBeNull();
    expect(observedQuota(reading, file, 3, now + 10 * 60_000)).toBeNull();
    expect(observedQuota(reading, { ...file, authIndex: '2' }, 3, now)).toBeNull();
    expect(observedQuota({ ...reading, accounts: [file, file] }, file, 3, now)).toBeNull();
    const unindexed = { name: 'a', provider: 'claude' };
    const unindexedReading = { ...reading, accounts: [unindexed] };
    expect(observedQuota(reading, unindexed, 3, now)).toBeNull();
    expect(observedQuota(unindexedReading, file, 3, now)).toBeNull();
    expect(observedQuota(unindexedReading, unindexed, 3, now)).toBeNull();
  });
  test('requires every active Codex credential to enable WebSockets', () => {
    const checks = recommendationChecks(
      {},
      [
        { name: 'a', provider: 'codex', websockets: true },
        { name: 'b', provider: 'codex' },
      ],
      null
    );
    expect(checks.find((check) => check.id === 'websockets')?.state).toBe('off');
  });
});
