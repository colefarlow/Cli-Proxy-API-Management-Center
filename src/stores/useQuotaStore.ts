/**
 * Quota cache that survives route switches.
 */

import { create } from 'zustand';
import { getQuotaCacheFileName } from '@/utils/quota/identity';
import type {
  AuthFileItem,
  AntigravityQuotaState,
  ClaudeQuotaState,
  CodexQuotaState,
  DevinQuotaState,
  KimiQuotaState,
  MetaQuotaState,
  PluginQuotaState,
  XaiQuotaState,
} from '@/types';

export interface QuotaCacheGeneration {
  cacheGeneration: number;
  fileGenerations: Record<string, number>;
  name?: string;
}

const instant = (value?: string | null): number => {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

const sameClaudeSource = (left: ClaudeQuotaState, right: ClaudeQuotaState): boolean =>
  left.sourceAuthIndex === right.sourceAuthIndex &&
  left.sourceConnectionRevision === right.sourceConnectionRevision &&
  left.sourceFileGeneration === right.sourceFileGeneration;

const withPlan = (state: ClaudeQuotaState, candidate: ClaudeQuotaState): ClaudeQuotaState =>
  state.planType || !candidate.planType ? state : { ...state, planType: candidate.planType };

export const mergeClaudeQuotaState = (
  previous: ClaudeQuotaState | undefined,
  incoming: ClaudeQuotaState
): ClaudeQuotaState => {
  if (previous === incoming) return previous;
  if (!previous || !sameClaudeSource(previous, incoming)) return incoming;

  const previousChecked = instant(previous.checkedAt ?? previous.observedAt);
  const incomingChecked = instant(incoming.checkedAt ?? incoming.observedAt);
  const previousObserved = instant(previous.observedAt);
  const incomingObserved = instant(incoming.observedAt);

  if (incoming.status === 'loading') {
    return {
      ...incoming,
      windows: previous.windows,
      extraUsage: previous.extraUsage,
      dollarWindows: previous.dollarWindows,
      observedAt: previous.observedAt,
      planType: previous.planType,
      stale: previous.stale,
    };
  }

  if (incoming.status === 'success') {
    if (
      (incoming.checkedAt || incoming.observedAt) &&
      (previousChecked > incomingChecked || previousObserved > incomingObserved)
    ) {
      return withPlan(previous, incoming);
    }
    if (
      previous.status === 'error' &&
      previous.checkedAt !== undefined &&
      previousObserved === incomingObserved &&
      previousChecked >= incomingChecked
    ) {
      return withPlan(previous, incoming);
    }
    const planType = incoming.planType ?? previous.planType;
    return incoming.planType !== undefined || planType === undefined
      ? incoming
      : { ...incoming, planType };
  }

  if (incoming.status === 'error') {
    if ((incoming.checkedAt || incoming.observedAt) && previousChecked > incomingChecked) {
      return previous;
    }
    if (
      previous.observedAt ||
      previous.windows.length ||
      previous.extraUsage ||
      previous.dollarWindows?.length
    ) {
      return {
        ...incoming,
        windows: previous.windows,
        extraUsage: previous.extraUsage,
        dollarWindows: previous.dollarWindows,
        observedAt: previous.observedAt,
        planType: previous.planType,
        stale: true,
      };
    }
  }

  return incoming;
};

export const stampClaudeQuotaState = (
  state: ClaudeQuotaState,
  file: Pick<AuthFileItem, 'name' | 'authIndex'>,
  generation: QuotaCacheGeneration,
  connectionRevision: number
): ClaudeQuotaState => ({
  ...state,
  checkedAt: state.checkedAt ?? state.observedAt ?? new Date().toISOString(),
  sourceAuthIndex: typeof file.authIndex === 'string' ? file.authIndex : '',
  sourceConnectionRevision: connectionRevision,
  sourceFileGeneration: generation.fileGenerations[file.name] ?? 0,
});

export const isClaudeQuotaStateCurrent = (
  state: ClaudeQuotaState | undefined,
  file: Pick<AuthFileItem, 'name' | 'authIndex'>,
  generation: QuotaCacheGeneration,
  connectionRevision: number
): boolean => {
  if (!state) return false;
  if (
    state.sourceAuthIndex === undefined &&
    state.sourceConnectionRevision === undefined &&
    state.sourceFileGeneration === undefined
  ) {
    return true;
  }
  return (
    state.sourceAuthIndex === (typeof file.authIndex === 'string' ? file.authIndex : '') &&
    state.sourceConnectionRevision === connectionRevision &&
    state.sourceFileGeneration === (generation.fileGenerations[file.name] ?? 0)
  );
};

type QuotaUpdater<T> = T | ((prev: T) => T);

interface QuotaStoreState {
  cacheGeneration: number;
  fileGenerations: Record<string, number>;
  antigravityQuota: Record<string, AntigravityQuotaState>;
  claudeQuota: Record<string, ClaudeQuotaState>;
  codexQuota: Record<string, CodexQuotaState>;
  devinQuota: Record<string, DevinQuotaState>;
  kimiQuota: Record<string, KimiQuotaState>;
  metaQuota: Record<string, MetaQuotaState>;
  pluginQuota: Record<string, PluginQuotaState>;
  xaiQuota: Record<string, XaiQuotaState>;
  setAntigravityQuota: (updater: QuotaUpdater<Record<string, AntigravityQuotaState>>) => void;
  setClaudeQuota: (updater: QuotaUpdater<Record<string, ClaudeQuotaState>>) => void;
  setCodexQuota: (updater: QuotaUpdater<Record<string, CodexQuotaState>>) => void;
  setDevinQuota: (updater: QuotaUpdater<Record<string, DevinQuotaState>>) => void;
  setKimiQuota: (updater: QuotaUpdater<Record<string, KimiQuotaState>>) => void;
  setMetaQuota: (updater: QuotaUpdater<Record<string, MetaQuotaState>>) => void;
  setPluginQuota: (updater: QuotaUpdater<Record<string, PluginQuotaState>>) => void;
  setXaiQuota: (updater: QuotaUpdater<Record<string, XaiQuotaState>>) => void;
  clearQuotaCache: (names?: string[]) => void;
}

const resolveUpdater = <T>(updater: QuotaUpdater<T>, prev: T): T => {
  if (typeof updater === 'function') {
    return (updater as (value: T) => T)(prev);
  }
  return updater;
};

export const useQuotaStore = create<QuotaStoreState>((set) => ({
  cacheGeneration: 0,
  fileGenerations: {},
  antigravityQuota: {},
  claudeQuota: {},
  codexQuota: {},
  devinQuota: {},
  kimiQuota: {},
  metaQuota: {},
  pluginQuota: {},
  xaiQuota: {},
  setAntigravityQuota: (updater) =>
    set((state) => ({
      antigravityQuota: resolveUpdater(updater, state.antigravityQuota),
    })),
  setClaudeQuota: (updater) =>
    set((state) => {
      const next = resolveUpdater(updater, state.claudeQuota);
      let merged = next;
      for (const [key, quota] of Object.entries(next)) {
        const previous = state.claudeQuota[key];
        const resolved = mergeClaudeQuotaState(previous, quota);
        if (resolved === quota) continue;
        if (merged === next) merged = { ...next };
        merged[key] = resolved;
      }
      return { claudeQuota: merged };
    }),
  setCodexQuota: (updater) =>
    set((state) => ({
      codexQuota: resolveUpdater(updater, state.codexQuota),
    })),
  setDevinQuota: (updater) =>
    set((state) => ({
      devinQuota: resolveUpdater(updater, state.devinQuota),
    })),
  setKimiQuota: (updater) =>
    set((state) => ({
      kimiQuota: resolveUpdater(updater, state.kimiQuota),
    })),
  setMetaQuota: (updater) =>
    set((state) => ({ metaQuota: resolveUpdater(updater, state.metaQuota) })),
  setPluginQuota: (updater) =>
    set((state) => ({
      pluginQuota: resolveUpdater(updater, state.pluginQuota),
    })),
  setXaiQuota: (updater) =>
    set((state) => ({
      xaiQuota: resolveUpdater(updater, state.xaiQuota),
    })),
  clearQuotaCache: (names) =>
    set((state) => {
      if (names) {
        if (names.length === 0) return state;
        const fileGenerations = { ...state.fileGenerations };
        names.forEach((name) => {
          fileGenerations[name] = (fileGenerations[name] ?? 0) + 1;
        });
        const invalidatedNames = new Set(names);
        const omitNames = <T>(cache: Record<string, T>): Record<string, T> => {
          const keysToDelete = Object.keys(cache).filter((key) =>
            invalidatedNames.has(getQuotaCacheFileName(key))
          );
          if (keysToDelete.length === 0) return cache;
          const next = { ...cache };
          keysToDelete.forEach((key) => delete next[key]);
          return next;
        };
        return {
          fileGenerations,
          antigravityQuota: omitNames(state.antigravityQuota),
          claudeQuota: omitNames(state.claudeQuota),
          codexQuota: omitNames(state.codexQuota),
          devinQuota: omitNames(state.devinQuota),
          kimiQuota: omitNames(state.kimiQuota),
          metaQuota: omitNames(state.metaQuota),
          pluginQuota: omitNames(state.pluginQuota),
          xaiQuota: omitNames(state.xaiQuota),
        };
      }
      return {
        cacheGeneration: state.cacheGeneration + 1,
        fileGenerations: {},
        antigravityQuota: {},
        claudeQuota: {},
        codexQuota: {},
        devinQuota: {},
        kimiQuota: {},
        metaQuota: {},
        pluginQuota: {},
        xaiQuota: {},
      };
    }),
}));

export const captureQuotaCacheGeneration = (name?: string): QuotaCacheGeneration => {
  const { cacheGeneration, fileGenerations } = useQuotaStore.getState();
  return { cacheGeneration, fileGenerations, name };
};

export const commitIfQuotaCacheCurrent = (
  generation: ReturnType<typeof captureQuotaCacheGeneration>,
  commit: () => void,
  name: string | undefined = generation.name
): boolean => {
  const current = useQuotaStore.getState();
  if (current.cacheGeneration !== generation.cacheGeneration) return false;
  // File-scoped requests survive mutations to unrelated credentials.
  if (name !== undefined) {
    if ((current.fileGenerations[name] ?? 0) !== (generation.fileGenerations[name] ?? 0)) {
      return false;
    }
  } else if (current.fileGenerations !== generation.fileGenerations) {
    return false;
  }
  commit();
  return true;
};
