import {
  codexQuota,
  quotaWindow,
  record,
  type AccountQuota,
  type RecordValue,
} from './atelierData';
import { normalizeClaudeUsageSnapshot } from '@/services/api/claudeUsage';

export interface QuotaPollTarget {
  name: string;
  provider: 'claude' | 'codex';
  authIndex: string;
  fileGeneration: number;
}

export interface QuotaPollSuccess extends QuotaPollTarget {
  payload: RecordValue;
  observedAt: string;
}

export interface QuotaPollResult {
  successes: QuotaPollSuccess[];
  failures: {
    name: string;
    authIndex: string;
    provider: 'claude' | 'codex';
    fileGeneration: number;
    statusCode?: number;
    retryAtMs?: number;
    checkedAt: string;
  }[];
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

const retryAfterMs = (headers: PollResponse['headers'], now: number): number | undefined => {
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
  retryAtByTarget: Record<string, number>,
  now = Date.now()
): QuotaPollTarget[] =>
  targets.filter((target) => (retryAtByTarget[quotaTargetKey(target)] ?? 0) <= now);

export const quotaTargetKey = (target: Pick<QuotaPollTarget, 'provider' | 'authIndex'>): string =>
  `${target.provider}\0${target.authIndex}`;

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
      const checkedAtMs = (options.now ?? Date.now)();
      const checkedAt = new Date(checkedAtMs).toISOString();
      if (response.statusCode === 200) {
        const parsed =
          typeof response.body === 'string' ? JSON.parse(response.body) : response.body;
        const payload = record(parsed);
        if (target.provider === 'claude' && !normalizeClaudeUsageSnapshot(payload)) {
          failures.push({
            ...target,
            statusCode: response.statusCode,
            checkedAt,
          });
        } else {
          successes.push({ ...target, payload, observedAt: checkedAt });
        }
      } else if (response.statusCode === 429) {
        const retryAt =
          retryAfterMs(response.headers, checkedAtMs) ?? checkedAtMs + options.rateLimitBackoffMs;
        failures.push({
          ...target,
          statusCode: response.statusCode,
          retryAtMs: retryAt,
          checkedAt,
        });
      } else {
        failures.push({
          ...target,
          statusCode: response.statusCode,
          checkedAt,
        });
      }
    } catch {
      failures.push({
        ...target,
        checkedAt: new Date((options.now ?? Date.now)()).toISOString(),
      });
    }
  }

  return { successes, failures, aborted: false };
}

export function mergeQuotaPollResult(
  previousQuota: Record<string, AccountQuota>,
  targets: QuotaPollTarget[],
  result: QuotaPollResult,
  connectionRevision: number
): Record<string, AccountQuota> {
  const quotas: Record<string, AccountQuota> = {};
  const targetByIdentity = new Map(targets.map((target) => [quotaTargetKey(target), target]));

  targets.forEach((target) => {
    const key = quotaTargetKey(target);
    const previous = previousQuota[key];
    if (
      previous?.provider === target.provider &&
      previous.authIndex === target.authIndex &&
      previous.connectionRevision === connectionRevision &&
      previous.fileGeneration === target.fileGeneration
    ) {
      quotas[key] = previous;
    }
  });

  result.successes.forEach((success) => {
    const { provider, authIndex, payload, observedAt, fileGeneration } = success;
    const rate = record(payload.rate_limit);
    quotas[quotaTargetKey(success)] = {
      ...(provider === 'claude'
        ? { weekly: quotaWindow(payload.seven_day), short: quotaWindow(payload.five_hour) }
        : codexQuota(rate)),
      error: false,
      provider,
      authIndex,
      connectionRevision,
      fileGeneration,
      checkedAt: observedAt,
      observedAt,
    };
  });

  result.failures.forEach((failure) => {
    const target = targetByIdentity.get(quotaTargetKey(failure));
    if (!target) return;
    const key = quotaTargetKey(target);
    quotas[key] = quotas[key]
      ? { ...quotas[key], error: true, checkedAt: failure.checkedAt }
      : {
          weekly: null,
          short: null,
          error: true,
          provider: target.provider,
          authIndex: target.authIndex,
          connectionRevision,
          fileGeneration: target.fileGeneration,
          checkedAt: failure.checkedAt,
          observedAt: null,
        };
  });

  return quotas;
}
