import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { apiClient } from '@/services/api/client';
import type { AuthFileItem } from '@/types/authFile';
import {
  captureQuotaCacheGeneration,
  commitIfQuotaCacheCurrent,
  stampClaudeQuotaState,
  useQuotaStore,
  type QuotaCacheGeneration,
} from '@/stores';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { getQuotaSourceIdentity } from '@/utils/quota/identity';
import {
  buildClaudeQuotaDataFromUsage,
  CLAUDE_CONFIG,
} from '@/features/quota/providers/claude/data';
import type { AccountQuota, HelperStatus, RecordValue } from './atelierData';
import {
  ATELIER_QUOTA_POLL_OPTIONS,
  mergeQuotaPollResult,
  pollAccountQuotas,
  readyQuotaPollTargets,
  type QuotaPollTarget,
  quotaTargetKey,
} from './quotaPolling';

export interface AtelierSnapshot {
  accounts: AuthFileItem[];
  config: RecordValue;
  quotas: Record<string, AccountQuota>;
  helper: HelperStatus | null;
  observedAt: Date | null;
  connectionRevision: number | null;
}
const EMPTY: AtelierSnapshot = {
  accounts: [],
  config: {},
  quotas: {},
  helper: null,
  observedAt: null,
  connectionRevision: null,
};

export function useAtelierSnapshot() {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<AtelierSnapshot>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const refreshRevisionRef = useRef<number | null>(null);
  const snapshotRevisionRef = useRef<number | null>(null);
  const retryAtByTargetRef = useRef<Record<string, number>>({});
  const activeRef = useRef(true);
  const setClaudeQuota = useQuotaStore((state) => state.setClaudeQuota);
  const refresh = useCallback((): Promise<void> => {
    const revision = apiClient.getConnectionRevision();
    if (refreshPromiseRef.current && refreshRevisionRef.current === revision) {
      return refreshPromiseRef.current;
    }
    if (snapshotRevisionRef.current !== null && snapshotRevisionRef.current !== revision) {
      snapshotRevisionRef.current = null;
      retryAtByTargetRef.current = {};
      setSnapshot(EMPTY);
    }
    setLoading(true);
    const connection = apiClient.captureConnection();
    const isCurrent = () => activeRef.current && revision === apiClient.getConnectionRevision();
    const task = (async () => {
      try {
        const [files, config, helper] = await Promise.all([
          authFilesApi.list(),
          connection.get<RecordValue>('/config'),
          window.proxyAtelier
            ? connection.get<HelperStatus>('/atelier/status').catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!isCurrent()) return;
        const generations = new Map<string, QuotaCacheGeneration>();
        const targets: QuotaPollTarget[] = files.files
          .filter(
            (file) =>
              !file.disabled && ['claude', 'codex'].includes(String(file.provider ?? file.type))
          )
          .map((file) => {
            const generation = captureQuotaCacheGeneration(file.name);
            const target: QuotaPollTarget = {
              name: file.name,
              provider: (file.provider ?? file.type) === 'claude' ? 'claude' : 'codex',
              authIndex: typeof file.authIndex === 'string' ? file.authIndex : '',
              fileGeneration: generation.fileGenerations[file.name] ?? 0,
              credentialIdentity: getQuotaSourceIdentity(file),
            };
            generations.set(quotaTargetKey(target), generation);
            return target;
          });
        const activeTargetKeys = new Set(targets.map(quotaTargetKey));
        Object.keys(retryAtByTargetRef.current).forEach((targetKey) => {
          if (!activeTargetKeys.has(targetKey)) delete retryAtByTargetRef.current[targetKey];
        });
        const poll = await pollAccountQuotas(
          readyQuotaPollTargets(targets, retryAtByTargetRef.current),
          async (target) => {
            if (!target.authIndex.trim()) {
              return { statusCode: 400, body: null };
            }
            const claude = target.provider === 'claude';
            const result = await connection.post<RecordValue>('/requests/api-call', {
              auth_index: target.authIndex,
              method: 'GET',
              url: claude
                ? 'https://api.anthropic.com/api/oauth/usage'
                : 'https://chatgpt.com/backend-api/wham/usage',
              header: {
                Authorization: 'Bearer $TOKEN$',
                Accept: 'application/json',
                ...(claude ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}),
              },
            });
            return {
              statusCode: Number(result.status_code),
              body: result.body ?? result.bodyText,
              headers: result.header as Record<string, string | string[] | undefined> | undefined,
            };
          },
          { ...ATELIER_QUOTA_POLL_OPTIONS, isCurrent }
        );
        if (!isCurrent() || poll.aborted) return;
        const currentTargetKeys = new Set(
          targets
            .filter((target) => {
              const generation = generations.get(quotaTargetKey(target));
              return Boolean(
                generation && commitIfQuotaCacheCurrent(generation, () => {}, target.name)
              );
            })
            .map(quotaTargetKey)
        );
        const currentTargets = targets.filter((target) =>
          currentTargetKeys.has(quotaTargetKey(target))
        );
        const currentPoll = {
          ...poll,
          successes: poll.successes.filter((entry) => currentTargetKeys.has(quotaTargetKey(entry))),
          failures: poll.failures.filter((entry) => currentTargetKeys.has(quotaTargetKey(entry))),
        };
        currentPoll.successes.forEach(
          (entry) => delete retryAtByTargetRef.current[quotaTargetKey(entry)]
        );
        currentPoll.failures.forEach((failure) => {
          if (failure.retryAtMs === undefined) return;
          retryAtByTargetRef.current[quotaTargetKey(failure)] = failure.retryAtMs;
        });
        currentPoll.successes.forEach((success) => {
          if (success.provider !== 'claude') return;
          const generation = generations.get(quotaTargetKey(success));
          if (!generation) return;
          const data = buildClaudeQuotaDataFromUsage(
            success.payload,
            t,
            success.observedAt,
            null,
            success.observedSequence
          );
          if (!data) return;
          const file = { name: success.name, authIndex: success.authIndex };
          const state = stampClaudeQuotaState(
            CLAUDE_CONFIG.buildSuccessState(data),
            file,
            generation,
            revision,
            success.credentialIdentity
          );
          commitIfQuotaCacheCurrent(
            generation,
            () =>
              setClaudeQuota((previous) => ({
                ...previous,
                [getQuotaCacheKey(file)]: state,
              })),
            success.name
          );
        });
        currentPoll.failures.forEach((failure) => {
          if (failure.provider !== 'claude') return;
          const generation = generations.get(quotaTargetKey(failure));
          if (!generation) return;
          const file = { name: failure.name, authIndex: failure.authIndex };
          const state = stampClaudeQuotaState(
            {
              ...CLAUDE_CONFIG.buildErrorState(t('atelier.quota_unavailable'), failure.statusCode),
              checkedAt: failure.checkedAt,
              checkedSequence: failure.checkedSequence,
            },
            file,
            generation,
            revision,
            failure.credentialIdentity
          );
          commitIfQuotaCacheCurrent(
            generation,
            () =>
              setClaudeQuota((previous) => ({
                ...previous,
                [getQuotaCacheKey(file)]: state,
              })),
            failure.name
          );
        });
        const observedAt = new Date().toISOString();
        setSnapshot((current) => {
          const previous = snapshotRevisionRef.current === revision ? current : EMPTY;
          const quotas = mergeQuotaPollResult(
            previous.quotas,
            currentTargets,
            currentPoll,
            revision
          );
          snapshotRevisionRef.current = revision;
          return {
            accounts: files.files,
            config,
            quotas,
            helper,
            observedAt: new Date(observedAt),
            connectionRevision: revision,
          };
        });
        setError(false);
      } catch {
        if (isCurrent()) setError(true);
      } finally {
        if (isCurrent()) setLoading(false);
      }
    })();
    refreshPromiseRef.current = task;
    refreshRevisionRef.current = revision;
    void task.finally(() => {
      if (refreshPromiseRef.current === task) {
        refreshPromiseRef.current = null;
        refreshRevisionRef.current = null;
      }
    });
    return task;
  }, [setClaudeQuota, t]);
  useEffect(() => {
    activeRef.current = true;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh();
    }, 300000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      activeRef.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refresh]);
  return { ...snapshot, loading, error, refresh };
}
