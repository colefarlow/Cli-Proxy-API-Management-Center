import { describe, expect, test } from 'bun:test';
import {
  isClaudeQuotaStateCurrent,
  mergeClaudeQuotaState,
  stampClaudeQuotaState,
} from '@/stores/useQuotaStore';
import type { ClaudeQuotaState } from '@/types';

const file = {
  name: 'claude.json',
  type: 'claude',
  provider: 'claude',
  authIndex: 'claude-index',
  email: 'current@example.test',
};
const source = {
  cacheGeneration: 2,
  fileGenerations: { 'claude.json': 4 },
  name: 'claude.json',
};
const success = (
  usedPercent: number,
  observedAt: string,
  checkedAt = observedAt
): ClaudeQuotaState => ({
  status: 'success',
  windows: [{ id: 'weekly', label: 'Weekly', usedPercent, resetLabel: '' }],
  observedAt,
  checkedAt,
});

describe('Claude quota state ordering', () => {
  test('binds a reading to auth index, connection and file generation', () => {
    const state = stampClaudeQuotaState(success(20, '2026-12-05T00:00:00Z'), file, source, 7);
    expect(state).toMatchObject({
      sourceAuthIndex: 'claude-index',
      sourceConnectionRevision: 7,
      sourceFileGeneration: 4,
    });
    expect(isClaudeQuotaStateCurrent(state, file, source, 7)).toBe(true);
    expect(isClaudeQuotaStateCurrent(state, { ...file, authIndex: 'replacement' }, source, 7)).toBe(
      false
    );
    expect(
      isClaudeQuotaStateCurrent(
        state,
        file,
        { ...source, fileGenerations: { 'claude.json': 5 } },
        7
      )
    ).toBe(false);
    expect(isClaudeQuotaStateCurrent(state, file, source, 8)).toBe(false);
    expect(
      isClaudeQuotaStateCurrent(state, { ...file, email: 'replacement@example.test' }, source, 7)
    ).toBe(false);
  });

  test('newer usage wins while an older slow manual result can still add its plan', () => {
    const loading = stampClaudeQuotaState(
      { status: 'loading', windows: [], checkedAt: '2026-12-05T00:00:10Z' },
      file,
      source,
      7
    );
    const background = stampClaudeQuotaState(success(40, '2026-12-05T00:00:20Z'), file, source, 7);
    const duringLoad = mergeClaudeQuotaState(loading, background);
    expect(duringLoad).toMatchObject({ status: 'success', observedAt: '2026-12-05T00:00:20Z' });

    const slowManual = stampClaudeQuotaState(
      { ...success(20, '2026-12-05T00:00:15Z', '2026-12-05T00:00:30Z'), planType: 'plan_max20' },
      file,
      source,
      7
    );
    const merged = mergeClaudeQuotaState(duringLoad, slowManual);
    expect(merged.windows[0].usedPercent).toBe(40);
    expect(merged.observedAt).toBe('2026-12-05T00:00:20Z');
    expect(merged.planType).toBe('plan_max20');
  });

  test('an equal-reading replay cannot clear a newer failure', () => {
    const lastGood = stampClaudeQuotaState(success(20, '2026-12-05T00:00:10Z'), file, source, 7);
    const failed = stampClaudeQuotaState(
      {
        status: 'error',
        windows: [],
        error: 'unavailable',
        checkedAt: '2026-12-05T00:00:20Z',
      },
      file,
      source,
      7
    );
    const stale = mergeClaudeQuotaState(lastGood, failed);
    expect(stale).toMatchObject({ status: 'error', stale: true });
    expect(mergeClaudeQuotaState(stale, lastGood)).toEqual(stale);
  });

  test('response sequence breaks equal-clock ties and loading never outranks a response', () => {
    const observedAt = '2026-12-05T00:00:10Z';
    const delayedPoll = stampClaudeQuotaState(
      { ...success(10, observedAt), observedSequence: 10, checkedSequence: 10 },
      file,
      source,
      7
    );
    const newerManual = stampClaudeQuotaState(
      { ...success(20, observedAt), observedSequence: 11, checkedSequence: 11 },
      file,
      source,
      7
    );
    expect(mergeClaudeQuotaState(newerManual, delayedPoll)).toBe(newerManual);

    const failed = stampClaudeQuotaState(
      {
        status: 'error',
        windows: [],
        error: 'failed',
        checkedAt: observedAt,
        checkedSequence: 12,
      },
      file,
      source,
      7
    );
    expect(mergeClaudeQuotaState(failed, delayedPoll)).toBe(failed);

    const loading = stampClaudeQuotaState(
      { status: 'loading', windows: [], checkedAt: observedAt },
      file,
      source,
      7
    );
    const loadingWithOldData = mergeClaudeQuotaState(delayedPoll, loading);
    const confirmedDuringLoad = stampClaudeQuotaState(
      {
        ...success(30, observedAt),
        observedSequence: 11,
        checkedSequence: 11,
      },
      file,
      source,
      7
    );
    expect(mergeClaudeQuotaState(loadingWithOldData, confirmedDuringLoad)).toBe(
      confirmedDuringLoad
    );
  });

  test('a null usage-only plan preserves the known plan for the same identity', () => {
    const previous = stampClaudeQuotaState(
      { ...success(20, '2026-12-05T00:00:10Z'), planType: 'plan_max20' },
      file,
      source,
      7
    );
    const incoming = stampClaudeQuotaState(
      { ...success(30, '2026-12-05T00:00:20Z'), planType: null },
      file,
      source,
      7
    );
    expect(mergeClaudeQuotaState(previous, incoming).planType).toBe('plan_max20');
  });

  test('a newer success replaces an older undated failure', () => {
    const failed = stampClaudeQuotaState(
      {
        status: 'error',
        windows: [],
        error: 'rate limited',
        checkedAt: '2026-12-05T00:00:10Z',
      },
      file,
      source,
      7
    );
    const recovered = stampClaudeQuotaState(success(30, '2026-12-05T00:00:20Z'), file, source, 7);
    expect(mergeClaudeQuotaState(failed, recovered)).toMatchObject(recovered);
  });

  test('a replacement never inherits windows or plan from the previous identity', () => {
    const previous = stampClaudeQuotaState(
      { ...success(10, '2026-12-05T00:00:00Z'), planType: 'plan_max20' },
      file,
      source,
      7
    );
    const replacement = stampClaudeQuotaState(
      {
        status: 'error',
        windows: [],
        error: 'unavailable',
        checkedAt: '2026-12-05T00:01:00Z',
      },
      { ...file, authIndex: 'replacement-index' },
      source,
      7
    );
    expect(mergeClaudeQuotaState(previous, replacement)).toMatchObject({
      status: 'error',
      windows: [],
      sourceAuthIndex: 'replacement-index',
    });
    expect(mergeClaudeQuotaState(previous, replacement).planType).toBeUndefined();
  });
});
