import { describe, expect, test } from 'bun:test';
import {
  codexQuota,
  quotaWindow,
  recommendationChecks,
  summarizeAccounts,
} from '../src/features/atelier/atelierData';

describe('Atelier observations', () => {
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
      recommendationChecks({}, [], { ...helper, lastReason }).find(
        (check) => check.id === 'priority'
      );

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

  test('an invalid numeric reset is retained as an unknown date instead of throwing', () => {
    expect(() => quotaWindow({ utilization: 20, reset_at: Number.MAX_VALUE })).not.toThrow();
    expect(quotaWindow({ utilization: 20, reset_at: Number.MAX_VALUE })).toEqual({
      remaining: 80,
      resetsAt: null,
    });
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
