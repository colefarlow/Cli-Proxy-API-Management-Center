import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { apiClient } from '@/services/api/client';
import type { AuthFileItem, ClaudeQuotaState } from '@/types';
import { isClaudeFile, isDisabledAuthFile } from '@/utils/quota';
import {
  codexQuota,
  record,
  type AccountQuota,
  type HelperStatus,
  type RecordValue,
} from './atelierData';
import {
  atelierClaudeIdentity,
  createAtelierClaudeReader,
  type AtelierClaudeRead,
} from './quotaPolling';

export interface AtelierSnapshot {
  accounts: AuthFileItem[];
  config: RecordValue;
  quotas: Record<string, AccountQuota>;
  claudeCards: Record<string, ClaudeQuotaState>;
  helper: HelperStatus | null;
  observedAt: Date | null;
}

const EMPTY: AtelierSnapshot = {
  accounts: [],
  config: {},
  quotas: {},
  claudeCards: {},
  helper: null,
  observedAt: null,
};

export function useAtelierSnapshot() {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<AtelierSnapshot>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const accountsRef = useRef<AuthFileItem[]>([]);
  const readerRef = useRef(createAtelierClaudeReader());
  const refreshRef = useRef<Promise<void> | null>(null);

  const identityCurrent = useCallback((file: AuthFileItem) => {
    const identity = atelierClaudeIdentity(file);
    return accountsRef.current.some(
      (candidate) => isClaudeFile(candidate) && atelierClaudeIdentity(candidate) === identity
    );
  }, []);

  const applyClaudeRead = useCallback(
    (result: AtelierClaudeRead) => {
      if (result.status === 'stale' || result.status === 'backoff') return;
      setSnapshot((current) => {
        if (!identityCurrent(result.file)) return current;
        const previousCard = current.claudeCards[result.identity];
        if (result.status === 'success') {
          return {
            ...current,
            quotas: { ...current.quotas, [result.file.name]: result.quota },
            claudeCards: { ...current.claudeCards, [result.identity]: result.card },
          };
        }
        return {
          ...current,
          quotas: {
            ...current.quotas,
            [result.file.name]: {
              weekly: current.quotas[result.file.name]?.weekly ?? null,
              short: current.quotas[result.file.name]?.short ?? null,
              error: true,
            },
          },
          claudeCards: {
            ...current.claudeCards,
            [result.identity]: previousCard
              ? {
                  ...previousCard,
                  status: 'error',
                  error: result.error instanceof Error ? result.error.message : 'quota unavailable',
                  stale: true,
                }
              : {
                  status: 'error',
                  windows: [],
                  error: result.error instanceof Error ? result.error.message : 'quota unavailable',
                  stale: false,
                },
          },
        };
      });
    },
    [identityCurrent]
  );

  const readClaude = useCallback(
    async (file: AuthFileItem, connection = apiClient.captureConnection()) => {
      const revision = apiClient.getConnectionRevision();
      const result = await readerRef.current.read(file, {
        connection,
        current: () => revision === apiClient.getConnectionRevision(),
        identityCurrent: () => identityCurrent(file),
        t,
      });
      applyClaudeRead(result);
    },
    [applyClaudeRead, identityCurrent, t]
  );

  const refresh = useCallback((): Promise<void> => {
    if (refreshRef.current) return refreshRef.current;
    setLoading(true);
    const connection = apiClient.captureConnection();
    const revision = apiClient.getConnectionRevision();
    const current = () => revision === apiClient.getConnectionRevision();
    const task = (async () => {
      try {
        const [files, config, helper] = await Promise.all([
          authFilesApi.list(),
          connection.get<RecordValue>('/config'),
          window.proxyAtelier
            ? connection.get<HelperStatus>('/atelier/status').catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!current()) return;
        accountsRef.current = files.files;
        const claudeFiles = files.files.filter(
          (file) => isClaudeFile(file) && !isDisabledAuthFile(file)
        );
        const codexFiles = files.files.filter(
          (file) => !file.disabled && (file.provider ?? file.type) === 'codex'
        );
        const codexQuotas: Record<string, AccountQuota> = {};
        await Promise.all([
          Promise.all(claudeFiles.map((file) => readClaude(file, connection))),
          Promise.all(
            codexFiles.map(async (file) => {
              try {
                if (!current() || !accountsRef.current.includes(file)) return;
                const result = await connection.post<RecordValue>('/requests/api-call', {
                  auth_index: String(file.authIndex),
                  method: 'GET',
                  url: 'https://chatgpt.com/backend-api/wham/usage',
                  header: { Authorization: 'Bearer $TOKEN$', Accept: 'application/json' },
                });
                if (!current() || !accountsRef.current.includes(file)) return;
                if (result.status_code !== 200) throw new Error('quota unavailable');
                const payload = record(
                  typeof result.body === 'string' ? JSON.parse(result.body) : result.body
                );
                codexQuotas[file.name] = {
                  ...codexQuota(record(payload.rate_limit)),
                  error: false,
                };
              } catch {
                codexQuotas[file.name] = { weekly: null, short: null, error: true };
              }
            })
          ),
        ]);
        if (!current()) return;
        setSnapshot((currentSnapshot) => ({
          ...currentSnapshot,
          accounts: files.files,
          config,
          quotas: { ...currentSnapshot.quotas, ...codexQuotas },
          helper,
          observedAt: new Date(),
        }));
        setError(false);
      } catch {
        if (current()) setError(true);
      } finally {
        if (current()) setLoading(false);
      }
    })();
    refreshRef.current = task;
    void task.finally(() => {
      if (refreshRef.current === task) refreshRef.current = null;
    });
    return task;
  }, [readClaude]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh();
    }, 300000);
    return () => clearInterval(timer);
  }, [refresh]);

  return { ...snapshot, loading, error, refresh, refreshClaude: readClaude };
}
