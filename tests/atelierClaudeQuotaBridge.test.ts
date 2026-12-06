import { describe, expect, test } from 'bun:test';
import i18n from '@/i18n';
import {
  buildVisibleClaudeQuotaStates,
  mergeClaudeQuotaCardUpdates,
} from '@/features/atelier/claudeQuotaBridge';
import { useQuotaStore } from '@/stores';

describe('Atelier Claude quota card bridge', () => {
  test('hydrates only visible enabled Claude cards from shared snapshot reads', () => {
    const observations = {
      'visible.json': {
        payload: {
          five_hour: { utilization: 10, resets_at: '2026-12-06T00:00:00Z' },
          seven_day: { utilization: 20, resets_at: '2026-12-12T00:00:00Z' },
        },
        observedAt: '2026-12-05T00:00:00Z',
        authIndex: 'visible-index',
        connectionRevision: 7,
      },
      'off-page.json': {
        payload: {
          five_hour: { utilization: 90, resets_at: '2026-12-06T00:00:00Z' },
          seven_day: { utilization: 90, resets_at: '2026-12-12T00:00:00Z' },
        },
        observedAt: '2026-12-05T00:00:00Z',
        authIndex: 'off-page-index',
        connectionRevision: 7,
      },
    };
    const states = buildVisibleClaudeQuotaStates(
      [
        { name: 'visible.json', type: 'claude', authIndex: 'visible-index' },
        { name: 'disabled.json', type: 'claude', disabled: true },
        { name: 'codex.json', type: 'codex' },
      ],
      observations,
      {},
      7,
      i18n.t
    );

    expect(Object.keys(states)).toEqual(['visible.json']);
    expect(states['visible.json']).toMatchObject({
      status: 'success',
      observedAt: '2026-12-05T00:00:00Z',
      stale: false,
    });
    expect(states['visible.json'].windows.map((window) => window.id)).toEqual([
      'five-hour',
      'seven-day',
    ]);
  });

  test('rejects observations from a replaced credential or another host connection', () => {
    const observation = {
      'same-name.json': {
        payload: {
          five_hour: { utilization: 10, resets_at: '2026-12-06T00:00:00Z' },
          seven_day: { utilization: 20, resets_at: '2026-12-12T00:00:00Z' },
        },
        observedAt: '2026-12-05T00:00:00Z',
        authIndex: 'old-index',
        connectionRevision: 7,
      },
    };
    expect(
      buildVisibleClaudeQuotaStates(
        [{ name: 'same-name.json', type: 'claude', authIndex: 'new-index' }],
        observation,
        {},
        7,
        i18n.t
      )
    ).toEqual({});
    expect(
      buildVisibleClaudeQuotaStates(
        [{ name: 'same-name.json', type: 'claude', authIndex: 'old-index' }],
        observation,
        {},
        8,
        i18n.t
      )
    ).toEqual({});
  });

  test('surfaces a first failure and marks retained usage stale with its observation time', () => {
    const file = { name: 'failed.json', type: 'claude', authIndex: 'failed-index' };
    const firstFailure = buildVisibleClaudeQuotaStates(
      [file],
      {},
      { 'failed.json': { weekly: null, short: null, error: true } },
      7,
      i18n.t
    );
    expect(firstFailure['failed.json']).toMatchObject({ status: 'error', stale: false });

    const retained = buildVisibleClaudeQuotaStates(
      [file],
      {
        'failed.json': {
          payload: {
            five_hour: { utilization: 10, resets_at: '2026-12-06T00:00:00Z' },
            seven_day: { utilization: 20, resets_at: '2026-12-12T00:00:00Z' },
          },
          observedAt: '2026-12-05T00:00:00Z',
          authIndex: 'failed-index',
          connectionRevision: 7,
        },
      },
      { 'failed.json': { weekly: null, short: null, error: true } },
      7,
      i18n.t
    );
    expect(retained['failed.json']).toMatchObject({
      status: 'error',
      stale: true,
      observedAt: '2026-12-05T00:00:00Z',
    });
  });

  test('keeps a known plan when a shared usage update has no profile read', () => {
    const previous = {
      'visible.json': {
        status: 'success' as const,
        windows: [],
        planType: 'plan_max20',
        observedAt: '2026-12-04T00:00:00Z',
      },
    };
    const updates = {
      'visible.json': {
        status: 'success' as const,
        windows: [],
        planType: null,
        observedAt: '2026-12-05T00:00:00Z',
      },
    };
    expect(mergeClaudeQuotaCardUpdates(previous, updates)['visible.json'].planType).toBe(
      'plan_max20'
    );

    const replaced = mergeClaudeQuotaCardUpdates(
      {
        'visible.json': {
          ...previous['visible.json'],
          sourceAuthIndex: 'old-index',
          sourceConnectionRevision: 7,
        },
      },
      {
        'visible.json': {
          ...updates['visible.json'],
          sourceAuthIndex: 'new-index',
          sourceConnectionRevision: 7,
        },
      }
    );
    expect(replaced['visible.json'].planType).toBeNull();
  });

  test('marks an equal-timestamp last-good card stale when renewal fails', () => {
    const observedAt = '2026-12-05T00:00:00Z';
    const previous = {
      'visible.json': { status: 'success' as const, windows: [], observedAt, stale: false },
    };
    const updates = {
      'visible.json': {
        status: 'error' as const,
        windows: [],
        observedAt,
        stale: true,
        error: 'unavailable',
      },
    };
    expect(mergeClaudeQuotaCardUpdates(previous, updates)['visible.json']).toMatchObject({
      status: 'error',
      stale: true,
      observedAt,
    });
  });

  test('a failed replacement cannot restore windows or plan from the old same-name account', () => {
    const store = useQuotaStore.getState();
    store.clearQuotaCache();
    store.setClaudeQuota({
      'same-name.json': {
        status: 'success',
        windows: [
          {
            id: 'old',
            label: 'Old account',
            usedPercent: 10,
            resetLabel: '',
          },
        ],
        planType: 'plan_max20',
        observedAt: '2026-12-05T00:00:00Z',
        sourceAuthIndex: 'old-index',
        sourceConnectionRevision: 7,
      },
    });
    store.setClaudeQuota({
      'same-name.json': {
        status: 'error',
        windows: [],
        error: 'unavailable',
        stale: false,
        planType: null,
        sourceAuthIndex: 'new-index',
        sourceConnectionRevision: 7,
      },
    });

    expect(useQuotaStore.getState().claudeQuota['same-name.json']).toMatchObject({
      status: 'error',
      windows: [],
      planType: null,
      sourceAuthIndex: 'new-index',
    });
    store.clearQuotaCache();
  });
});
