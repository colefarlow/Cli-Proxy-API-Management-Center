import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { apiClient } from '@/services/api/client';
import type { AuthFileItem } from '@/types/authFile';
import {
  captureQuotaCacheGeneration,
  commitIfQuotaCacheCurrent,
  isClaudeQuotaStateCurrent,
  useQuotaStore,
  type QuotaCacheGeneration,
} from '@/stores';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { getQuotaSourceIdentity } from '@/utils/quota/identity';
import {
  checkClaudeQuotaBatch,
  beginClaudeFileListRead,
  registerClaudeQuotaFiles,
} from '@/features/quota/claudeQuotaCoordinator';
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
    const fileListAttempt = beginClaudeFileListRead(revision);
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
        registerClaudeQuotaFiles(files.files, revision, fileListAttempt);
        const claudeFiles = files.files.filter(
          (file) => !file.disabled && (file.provider ?? file.type) === 'claude'
        );
        const generations = new Map<string, QuotaCacheGeneration>();
        const targets: QuotaPollTarget[] = files.files
          .filter((file) => !file.disabled && (file.provider ?? file.type) === 'codex')
          .map((file) => {
            const generation = captureQuotaCacheGeneration(file.name);
            const target: QuotaPollTarget = {
              name: file.name,
              provider: 'codex',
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
        const [claudeResults, poll] = await Promise.all([
          checkClaudeQuotaBatch(claudeFiles, t, {
            respectBackoff: true,
            spacingMs: ATELIER_QUOTA_POLL_OPTIONS.spacingMs,
          }),
          pollAccountQuotas(
            readyQuotaPollTargets(targets, retryAtByTargetRef.current),
            async (target) => {
              if (!target.authIndex.trim()) {
                return { statusCode: 400, body: null };
              }
              const result = await connection.post<RecordValue>('/requests/api-call', {
                auth_index: target.authIndex,
                method: 'GET',
                url: 'https://chatgpt.com/backend-api/wham/usage',
                header: {
                  Authorization: 'Bearer $TOKEN$',
                  Accept: 'application/json',
                },
              });
              return {
                statusCode: Number(result.status_code),
                body: result.body ?? result.bodyText,
                headers: result.header as Record<string, string | string[] | undefined> | undefined,
              };
            },
            { ...ATELIER_QUOTA_POLL_OPTIONS, isCurrent }
          ),
        ]);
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
        const observedAt = new Date().toISOString();
        setSnapshot((current) => {
          const previous = snapshotRevisionRef.current === revision ? current : EMPTY;
          const codexQuotas = mergeQuotaPollResult(
            previous.quotas,
            currentTargets,
            currentPoll,
            revision
          );
          const claudeQuotas: Record<string, AccountQuota> = {};
          claudeResults.forEach((result) => {
            const file = result.file;
            const generation = captureQuotaCacheGeneration(file.name);
            const state = useQuotaStore.getState().claudeQuota[getQuotaCacheKey(file)];
            if (!isClaudeQuotaStateCurrent(state, file, generation, revision)) return;
            const weekly = state?.windows.find((window) => window.periodHours === 168);
            const short = state?.windows.find((window) => window.periodHours === 5);
            const target = {
              name: file.name,
              provider: 'claude' as const,
              authIndex: typeof file.authIndex === 'string' ? file.authIndex : '',
              fileGeneration: generation.fileGenerations[file.name] ?? 0,
              credentialIdentity: getQuotaSourceIdentity(file),
            };
            const window = (value: typeof weekly) =>
              value && typeof value.usedPercent === 'number'
                ? {
                    remaining: Math.max(0, Math.min(100, 100 - value.usedPercent)),
                    resetsAt:
                      typeof value.resetAtMs === 'number'
                        ? new Date(value.resetAtMs).toISOString()
                        : null,
                  }
                : null;
            claudeQuotas[quotaTargetKey(target)] = {
              weekly: window(weekly),
              short: window(short),
              error: state?.status === 'error',
              provider: 'claude',
              authIndex: target.authIndex,
              connectionRevision: revision,
              fileGeneration: target.fileGeneration,
              credentialIdentity: target.credentialIdentity,
              checkedAt: observedAt,
              observedAt: state?.observedAt ?? null,
            };
          });
          const quotas = { ...codexQuotas, ...claudeQuotas };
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
  }, [t]);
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
