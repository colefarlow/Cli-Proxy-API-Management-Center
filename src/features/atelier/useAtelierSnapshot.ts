import { useCallback, useEffect, useRef, useState } from 'react';
import { authFilesApi } from '@/services/api';
import { apiClient } from '@/services/api/client';
import type { AuthFileItem } from '@/types/authFile';
import type { AccountQuota, HelperStatus, RecordValue } from './atelierData';
import {
  ATELIER_QUOTA_POLL_OPTIONS,
  mergeQuotaPollResult,
  pollAccountQuotas,
  readyQuotaPollTargets,
  type ClaudeUsageObservation,
  type QuotaPollTarget,
} from './quotaPolling';

export interface AtelierSnapshot {
  accounts: AuthFileItem[];
  config: RecordValue;
  quotas: Record<string, AccountQuota>;
  claudeUsage: Record<string, ClaudeUsageObservation>;
  helper: HelperStatus | null;
  observedAt: Date | null;
  connectionRevision: number | null;
}
const EMPTY: AtelierSnapshot = {
  accounts: [],
  config: {},
  quotas: {},
  claudeUsage: {},
  helper: null,
  observedAt: null,
  connectionRevision: null,
};

export function useAtelierSnapshot() {
  const [snapshot, setSnapshot] = useState<AtelierSnapshot>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const refreshRevisionRef = useRef<number | null>(null);
  const snapshotRevisionRef = useRef<number | null>(null);
  const retryAtByAuthIndexRef = useRef<Record<string, number>>({});
  const refresh = useCallback((): Promise<void> => {
    const revision = apiClient.getConnectionRevision();
    if (refreshPromiseRef.current && refreshRevisionRef.current === revision) {
      return refreshPromiseRef.current;
    }
    if (snapshotRevisionRef.current !== null && snapshotRevisionRef.current !== revision) {
      snapshotRevisionRef.current = null;
      retryAtByAuthIndexRef.current = {};
      setSnapshot(EMPTY);
    }
    setLoading(true);
    const connection = apiClient.captureConnection();
    const isCurrent = () => revision === apiClient.getConnectionRevision();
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
        const fileByName = new Map(files.files.map((file) => [file.name, file]));
        const targets: QuotaPollTarget[] = files.files
          .filter(
            (file) =>
              !file.disabled && ['claude', 'codex'].includes(String(file.provider ?? file.type))
          )
          .map((file) => ({
            name: file.name,
            provider: (file.provider ?? file.type) === 'claude' ? 'claude' : 'codex',
            authIndex: typeof file.authIndex === 'string' ? file.authIndex : '',
          }));
        const activeAuthIndexes = new Set(targets.map((target) => target.authIndex));
        Object.keys(retryAtByAuthIndexRef.current).forEach((authIndex) => {
          if (!activeAuthIndexes.has(authIndex)) delete retryAtByAuthIndexRef.current[authIndex];
        });
        const poll = await pollAccountQuotas(
          readyQuotaPollTargets(targets, retryAtByAuthIndexRef.current),
          async (target) => {
            const file = fileByName.get(target.name);
            const authIndex = file?.authIndex;
            if (typeof authIndex !== 'string' || !authIndex.trim()) {
              return { statusCode: 400, body: null };
            }
            const claude = target.provider === 'claude';
            const result = await connection.post<RecordValue>('/requests/api-call', {
              auth_index: authIndex,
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
        poll.successes.forEach(({ authIndex }) => delete retryAtByAuthIndexRef.current[authIndex]);
        poll.failures.forEach((failure) => {
          if (failure.retryAtMs === undefined) return;
          const target = targets.find((candidate) => candidate.name === failure.name);
          if (target) retryAtByAuthIndexRef.current[target.authIndex] = failure.retryAtMs;
        });
        const observedAt = new Date().toISOString();
        setSnapshot((current) => {
          const previous = snapshotRevisionRef.current === revision ? current : EMPTY;
          const merged = mergeQuotaPollResult(
            previous.quotas,
            previous.claudeUsage,
            targets,
            poll,
            observedAt,
            revision
          );
          snapshotRevisionRef.current = revision;
          return {
            accounts: files.files,
            config,
            quotas: merged.quotas,
            claudeUsage: merged.claudeUsage,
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
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh();
    }, 300000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refresh]);
  return { ...snapshot, loading, error, refresh };
}
