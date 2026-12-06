import type { TFunction } from 'i18next';
import type { AuthFileItem, ClaudeQuotaState } from '@/types';
import { apiClient } from '@/services/api/client';
import {
  captureQuotaCacheGeneration,
  commitIfQuotaCacheCurrent,
  isClaudeQuotaStateCurrent,
  stampClaudeQuotaState,
  useQuotaStore,
} from '@/stores';
import { getStatusFromError } from '@/utils/quota';
import { getQuotaCacheKey, getQuotaSourceIdentity } from '@/utils/quota/identity';
import { CLAUDE_CONFIG, type ClaudeQuotaData } from './providers/claude/data';

type ClaudeFetcher = (file: AuthFileItem, t: TFunction) => Promise<ClaudeQuotaData>;

export type ClaudeQuotaCheckResult =
  | { status: 'success'; file: AuthFileItem; state: ClaudeQuotaState; data: ClaudeQuotaData }
  | { status: 'error'; file: AuthFileItem; state: ClaudeQuotaState; error: unknown }
  | { status: 'stale' | 'backoff'; file: AuthFileItem; state?: ClaudeQuotaState };

interface RegisteredIdentity {
  fileName: string;
  authIndex: string;
  sourceIdentity: string;
  connectionRevision: number;
}

interface CheckOptions {
  fetchQuota?: ClaudeFetcher;
  respectBackoff?: boolean;
}

const currentIdentityByCacheKey = new Map<string, RegisteredIdentity>();
const latestAttemptByCacheKey = new Map<string, number>();
const retryAtByIdentity = new Map<string, number>();
let nextAttempt = 0;
let nextFileListAttempt = 0;
const latestFileListAttemptByConnection = new Map<number, number>();

const authIndexFor = (file: AuthFileItem): string =>
  typeof file.authIndex === 'string' ? file.authIndex : '';

const identityFor = (file: AuthFileItem, connectionRevision: number): RegisteredIdentity => ({
  fileName: file.name,
  authIndex: authIndexFor(file),
  sourceIdentity: getQuotaSourceIdentity(file),
  connectionRevision,
});

const sameIdentity = (left: RegisteredIdentity, right: RegisteredIdentity): boolean =>
  left.authIndex === right.authIndex &&
  left.sourceIdentity === right.sourceIdentity &&
  left.connectionRevision === right.connectionRevision;

const retryKey = (file: AuthFileItem, connectionRevision: number): string => {
  const identity = identityFor(file, connectionRevision);
  return `${file.name}\0${identity.authIndex}\0${identity.sourceIdentity}\0${connectionRevision}`;
};

const hasUsefulData = (state?: ClaudeQuotaState): boolean =>
  Boolean(
    state?.observedAt || state?.windows.length || state?.extraUsage || state?.dollarWindows?.length
  );

export function registerClaudeQuotaFiles(
  files: AuthFileItem[],
  connectionRevision = apiClient.getConnectionRevision(),
  listAttempt = beginClaudeFileListRead(connectionRevision)
): boolean {
  const latest = latestFileListAttemptByConnection.get(connectionRevision) ?? 0;
  if (listAttempt < latest) return false;
  latestFileListAttemptByConnection.set(connectionRevision, listAttempt);
  const activeKeys = new Set<string>();
  files.forEach((file) => {
    if (file.disabled || (file.provider ?? file.type) !== 'claude') return;
    const cacheKey = getQuotaCacheKey(file);
    activeKeys.add(cacheKey);
    const next = identityFor(file, connectionRevision);
    const previous = currentIdentityByCacheKey.get(cacheKey);
    if (previous && !sameIdentity(previous, next)) {
      latestAttemptByCacheKey.delete(cacheKey);
    }
    currentIdentityByCacheKey.set(cacheKey, next);
  });

  for (const [cacheKey, identity] of currentIdentityByCacheKey) {
    if (identity.connectionRevision === connectionRevision && activeKeys.has(cacheKey)) continue;
    currentIdentityByCacheKey.delete(cacheKey);
    latestAttemptByCacheKey.delete(cacheKey);
    useQuotaStore.getState().setClaudeQuota((previous) => {
      if (!(cacheKey in previous)) return previous;
      const next = { ...previous };
      delete next[cacheKey];
      return next;
    });
  }
  return true;
}

export function beginClaudeFileListRead(
  connectionRevision = apiClient.getConnectionRevision()
): number {
  nextFileListAttempt += 1;
  latestFileListAttemptByConnection.set(connectionRevision, nextFileListAttempt);
  return nextFileListAttempt;
}

export async function checkClaudeQuota(
  file: AuthFileItem,
  t: TFunction,
  options: CheckOptions = {}
): Promise<ClaudeQuotaCheckResult> {
  const connectionRevision = apiClient.getConnectionRevision();
  const identity = identityFor(file, connectionRevision);
  const cacheKey = getQuotaCacheKey(file);
  const registered = currentIdentityByCacheKey.get(cacheKey);
  if (registered && !sameIdentity(registered, identity)) {
    return { status: 'stale', file };
  }
  if (!registered) {
    const replacementKnown = Array.from(currentIdentityByCacheKey.values()).some(
      (candidate) =>
        candidate.fileName === file.name && candidate.connectionRevision === connectionRevision
    );
    if (replacementKnown) return { status: 'stale', file };
    currentIdentityByCacheKey.set(cacheKey, identity);
  }

  const retry = retryAtByIdentity.get(retryKey(file, connectionRevision)) ?? 0;
  if (options.respectBackoff && retry > Date.now()) {
    return {
      status: 'backoff',
      file,
      state: useQuotaStore.getState().claudeQuota[cacheKey],
    };
  }

  const attempt = ++nextAttempt;
  latestAttemptByCacheKey.set(cacheKey, attempt);
  const generation = captureQuotaCacheGeneration(file.name);
  const existing = useQuotaStore.getState().claudeQuota[cacheKey];
  const currentExisting = isClaudeQuotaStateCurrent(existing, file, generation, connectionRevision)
    ? existing
    : undefined;
  const loadingState = stampClaudeQuotaState(
    currentExisting
      ? { ...currentExisting, refreshing: true }
      : { status: 'idle', windows: [], refreshing: true },
    file,
    generation,
    connectionRevision
  );
  useQuotaStore.getState().setClaudeQuota((previous) => ({
    ...previous,
    [cacheKey]: loadingState,
  }));

  const isLatest = (): boolean => {
    const current = currentIdentityByCacheKey.get(cacheKey);
    return (
      latestAttemptByCacheKey.get(cacheKey) === attempt &&
      Boolean(current && sameIdentity(current, identity)) &&
      connectionRevision === apiClient.getConnectionRevision()
    );
  };

  try {
    const data = await (options.fetchQuota ?? CLAUDE_CONFIG.fetchQuota)(file, t);
    const latestState = useQuotaStore.getState().claudeQuota[cacheKey];
    const planType = data.planType ?? latestState?.planType ?? null;
    const state = stampClaudeQuotaState(
      {
        ...CLAUDE_CONFIG.buildSuccessState({ ...data, planType }),
        refreshing: false,
      },
      file,
      generation,
      connectionRevision
    );
    if (!isLatest()) return { status: 'stale', file };
    const committed = commitIfQuotaCacheCurrent(
      generation,
      () =>
        useQuotaStore.getState().setClaudeQuota((previous) => ({
          ...previous,
          [cacheKey]: state,
        })),
      file.name
    );
    if (!committed) return { status: 'stale', file };
    retryAtByIdentity.delete(retryKey(file, connectionRevision));
    return { status: 'success', file, state, data };
  } catch (error) {
    if (!isLatest()) return { status: 'stale', file };
    const status = getStatusFromError(error);
    if (status === 429) {
      const reportedRetry = (error as { retryAtMs?: unknown })?.retryAtMs;
      retryAtByIdentity.set(
        retryKey(file, connectionRevision),
        typeof reportedRetry === 'number' && reportedRetry > Date.now()
          ? reportedRetry
          : Date.now() + 300_000
      );
    }
    const lastGood = useQuotaStore.getState().claudeQuota[cacheKey];
    const errorState = stampClaudeQuotaState(
      hasUsefulData(lastGood)
        ? {
            ...lastGood,
            status: 'error',
            error: error instanceof Error ? error.message : t('common.unknown_error'),
            errorStatus: status,
            stale: true,
            refreshing: false,
          }
        : {
            ...CLAUDE_CONFIG.buildErrorState(
              error instanceof Error ? error.message : t('common.unknown_error'),
              status
            ),
            stale: false,
            refreshing: false,
          },
      file,
      generation,
      connectionRevision
    );
    const committed = commitIfQuotaCacheCurrent(
      generation,
      () =>
        useQuotaStore.getState().setClaudeQuota((previous) => ({
          ...previous,
          [cacheKey]: errorState,
        })),
      file.name
    );
    return committed
      ? { status: 'error', file, state: errorState, error }
      : { status: 'stale', file };
  }
}

export async function checkClaudeQuotaBatch(
  files: AuthFileItem[],
  t: TFunction,
  options: CheckOptions & { spacingMs?: number } = {}
): Promise<ClaudeQuotaCheckResult[]> {
  const results: ClaudeQuotaCheckResult[] = [];
  for (let index = 0; index < files.length; index += 1) {
    if (index > 0 && (options.spacingMs ?? 500) > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.spacingMs ?? 500));
    }
    results.push(await checkClaudeQuota(files[index], t, options));
  }
  return results;
}
