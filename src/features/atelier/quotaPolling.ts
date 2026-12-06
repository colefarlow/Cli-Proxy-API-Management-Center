import { codexQuota, quotaWindow, record, type AccountQuota, type RecordValue } from './atelierData';
import { normalizeClaudeUsageSnapshot } from '@/services/api/claudeUsage';

export interface QuotaPollTarget {
  name: string;
  provider: 'claude' | 'codex';
  authIndex: string;
}

export interface ClaudeUsageObservation {
  payload: RecordValue | null;
  observedAt: string | null;
  authIndex: string;
  connectionRevision: number;
}

export interface QuotaPollSuccess extends QuotaPollTarget {
  payload: RecordValue;
}

export interface QuotaPollResult {
  successes: QuotaPollSuccess[];
  failures: { name: string; statusCode?: number; retryAtMs?: number }[];
  aborted: boolean;
}

interface PollResponse {
  statusCode: number;
  body: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

interface PollOptions {
  spacingMs: number;
  rateLimitBackoffMs: number;
  sleep: (ms: number) => Promise<void>;
  isCurrent?: () => boolean;
  now?: () => number;
}

export const ATELIER_QUOTA_POLL_OPTIONS: PollOptions = {
  spacingMs: 500,
  rateLimitBackoffMs: 300000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const retryAfterMs = (
  headers: PollResponse['headers'],
  now: number
): number | undefined => {
  const entry = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after');
  const raw = Array.isArray(entry?.[1]) ? entry[1][0] : entry?.[1];
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const instant = Date.parse(raw);
  return Number.isFinite(instant) && instant > now ? instant : undefined;
};

export const readyQuotaPollTargets = (
  targets: QuotaPollTarget[],
  retryAtByAuthIndex: Record<string, number>,
  now = Date.now()
): QuotaPollTarget[] =>
  targets.filter((target) => (retryAtByAuthIndex[target.authIndex] ?? 0) <= now);

export async function pollAccountQuotas(
  targets: QuotaPollTarget[],
  request: (target: QuotaPollTarget) => Promise<PollResponse>,
  options: PollOptions
): Promise<QuotaPollResult> {
  const successes: QuotaPollSuccess[] = [];
  const failures: QuotaPollResult['failures'] = [];
  const isCurrent = options.isCurrent ?? (() => true);

  for (let index = 0; index < targets.length; index += 1) {
    if (!isCurrent()) return { successes, failures, aborted: true };
    if (index > 0 && options.spacingMs > 0) {
      await options.sleep(options.spacingMs);
      if (!isCurrent()) return { successes, failures, aborted: true };
    }

    const target = targets[index];
    if (!isCurrent()) return { successes, failures, aborted: true };
    try {
      const response = await request(target);
      if (!isCurrent()) return { successes, failures, aborted: true };
      if (response.statusCode === 200) {
        const parsed =
          typeof response.body === 'string' ? JSON.parse(response.body) : response.body;
        const payload = record(parsed);
        if (target.provider === 'claude' && !normalizeClaudeUsageSnapshot(payload)) {
          failures.push({ name: target.name, statusCode: response.statusCode });
        } else {
          successes.push({ ...target, payload });
        }
      } else if (response.statusCode === 429) {
        const now = (options.now ?? Date.now)();
        const retryAt = retryAfterMs(response.headers, now) ?? now + options.rateLimitBackoffMs;
        failures.push({ name: target.name, statusCode: response.statusCode, retryAtMs: retryAt });
      } else {
        failures.push({ name: target.name, statusCode: response.statusCode });
      }
    } catch {
      failures.push({ name: target.name });
    }
  }

  return { successes, failures, aborted: false };
}

export function mergeQuotaPollResult(
  previousQuota: Record<string, AccountQuota>,
  previousClaudeUsage: Record<string, ClaudeUsageObservation>,
  targets: QuotaPollTarget[],
  result: QuotaPollResult,
  observedAt: string,
  connectionRevision: number
): {
  quotas: Record<string, AccountQuota>;
  claudeUsage: Record<string, ClaudeUsageObservation>;
} {
  const quotas: Record<string, AccountQuota> = {};
  const claudeUsage: Record<string, ClaudeUsageObservation> = {};
  const targetByName = new Map(targets.map((target) => [target.name, target]));

  targets.forEach((target) => {
    const previousObservation = previousClaudeUsage[target.name];
    const sameClaudeCredential =
      target.provider === 'claude' &&
      previousObservation?.authIndex === target.authIndex &&
      previousObservation.connectionRevision === connectionRevision;
    const previous = previousQuota[target.name];
    if (previous && (target.provider !== 'claude' || sameClaudeCredential)) {
      quotas[target.name] = previous;
    }
    if (sameClaudeCredential) {
      claudeUsage[target.name] = previousObservation;
    }
  });

  result.successes.forEach(({ name, provider, authIndex, payload }) => {
    const rate = record(payload.rate_limit);
    quotas[name] = {
      ...(provider === 'claude'
        ? { weekly: quotaWindow(payload.seven_day), short: quotaWindow(payload.five_hour) }
        : codexQuota(rate)),
      error: false,
    };
    if (provider === 'claude') {
      claudeUsage[name] = { payload, observedAt, authIndex, connectionRevision };
    }
  });

  result.failures.forEach(({ name }) => {
    const target = targetByName.get(name);
    if (!target) return;
    quotas[name] = quotas[name]
      ? { ...quotas[name], error: true }
      : { weekly: null, short: null, error: true };
    if (target.provider === 'claude' && !claudeUsage[name]) {
      claudeUsage[name] = {
        payload: null,
        observedAt: null,
        authIndex: target.authIndex,
        connectionRevision,
      };
    }
  });

  return { quotas, claudeUsage };
}
