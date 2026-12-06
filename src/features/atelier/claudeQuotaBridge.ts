import type { TFunction } from 'i18next';
import type { AuthFileItem, ClaudeQuotaState } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { buildClaudeQuotaDataFromUsage, CLAUDE_CONFIG } from '@/features/quota/providers/claude/data';
import type { AccountQuota } from './atelierData';
import type { ClaudeUsageObservation } from './quotaPolling';

export function buildVisibleClaudeQuotaStates(
  files: AuthFileItem[],
  observations: Record<string, ClaudeUsageObservation>,
  quotas: Record<string, AccountQuota>,
  connectionRevision: number,
  t: TFunction
): Record<string, ClaudeQuotaState> {
  const states: Record<string, ClaudeQuotaState> = {};
  files.forEach((file) => {
    if (file.disabled || (file.provider ?? file.type) !== 'claude') return;
    const candidate = observations[file.name];
    const authIndex = typeof file.authIndex === 'string' ? file.authIndex : '';
    const observation =
      candidate?.authIndex === authIndex && candidate.connectionRevision === connectionRevision
        ? candidate
        : undefined;
    const failed = quotas[file.name]?.error === true;
    if (!observation) {
      if (failed) {
        states[getQuotaCacheKey(file)] = {
          ...CLAUDE_CONFIG.buildErrorState(t('atelier.quota_unavailable')),
          stale: false,
        };
      }
      return;
    }
    const data = buildClaudeQuotaDataFromUsage(
      observation.payload,
      t,
      observation.observedAt,
      null
    );
    if (!data) return;
    const state = CLAUDE_CONFIG.buildSuccessState(data);
    states[getQuotaCacheKey(file)] = failed
      ? {
          ...state,
          status: 'error',
          error: t('atelier.quota_unavailable'),
          stale: true,
        }
      : state;
  });
  return states;
}

export function mergeClaudeQuotaCardUpdates(
  previous: Record<string, ClaudeQuotaState>,
  updates: Record<string, ClaudeQuotaState>
): Record<string, ClaudeQuotaState> {
  let next = previous;
  Object.entries(updates).forEach(([key, incoming]) => {
    const current = previous[key];
    const incomingAt = Date.parse(incoming.observedAt ?? '');
    const currentAt = Date.parse(current?.observedAt ?? '');
    if (current?.status === 'loading') return;
    if (Number.isFinite(currentAt) && currentAt > incomingAt) return;
    if (
      currentAt === incomingAt &&
      current?.status === incoming.status &&
      current.stale === incoming.stale
    ) {
      return;
    }
    if (next === previous) next = { ...previous };
    next[key] = {
      ...incoming,
      planType: incoming.planType ?? current?.planType ?? null,
    };
  });
  return next;
}
