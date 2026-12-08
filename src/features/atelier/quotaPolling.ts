import type { TFunction } from 'i18next';
import type { AuthFileItem, ClaudeQuotaState, ClaudeUsagePayload } from '@/types';
import type { AccountQuota, RecordValue } from './atelierData';
import { quotaWindow, record } from './atelierData';
import { normalizeClaudeUsageSnapshot } from '@/services/api/claudeUsage';
import { buildClaudeQuotaWindows } from '@/features/quota/providers/claude/data';
import { CLAUDE_REQUEST_HEADERS, CLAUDE_USAGE_URL } from '@/utils/quota';

interface PinnedConnection {
  post<T = unknown>(url: string, data?: unknown): Promise<T>;
}

interface ReadContext {
  connection: PinnedConnection;
  current: () => boolean;
  identityCurrent: () => boolean;
  t: TFunction;
}

export type AtelierClaudeRead =
  | {
      status: 'success';
      identity: string;
      file: AuthFileItem;
      quota: AccountQuota;
      card: ClaudeQuotaState;
    }
  | { status: 'error'; identity: string; file: AuthFileItem; error: unknown }
  | { status: 'stale'; identity: string; file: AuthFileItem }
  | { status: 'backoff'; identity: string; file: AuthFileItem };

const RESET_LIMIT_MS = 8.64e15;

const safeReset = (value: unknown): unknown => {
  if (value === null || value === undefined || value === '') return value;
  const text = String(value).trim();
  const numeric = Number(text);
  const milliseconds = Number.isFinite(numeric) ? numeric * 1000 : Date.parse(text);
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > RESET_LIMIT_MS) return null;
  return value;
};

export const sanitizeClaudeUsageResets = (payload: RecordValue): ClaudeUsagePayload => {
  const sanitized: RecordValue = { ...payload };
  Object.entries(payload).forEach(([key, value]) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const window = value as RecordValue;
    if ('resets_at' in window) {
      sanitized[key] = { ...window, resets_at: safeReset(window.resets_at) };
    }
  });
  if (Array.isArray(payload.limits)) {
    sanitized.limits = payload.limits.map((value) => {
      const limit = record(value);
      return 'resets_at' in limit ? { ...limit, resets_at: safeReset(limit.resets_at) } : value;
    });
  }
  return sanitized as ClaudeUsagePayload;
};

export const atelierClaudeIdentity = (file: AuthFileItem): string => {
  const provider = String(file.provider ?? file.type ?? '')
    .trim()
    .toLowerCase();
  const authIndex = typeof file.authIndex === 'string' ? file.authIndex : '';
  const email = typeof file.email === 'string' ? file.email.trim().toLowerCase() : '';
  const projectId = typeof file.projectId === 'string' ? file.projectId.trim() : '';
  const version = `${String(file.modified ?? '')}:${String(file.size ?? '')}`;
  return JSON.stringify([provider, file.name, authIndex, email, projectId, version]);
};

const retryAt = (header: unknown, now: number): number => {
  const headers = record(header);
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after');
  const raw = Array.isArray(entry?.[1]) ? entry?.[1][0] : entry?.[1];
  if (raw !== undefined && raw !== null) {
    const seconds = Number(raw);
    const parsed = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }
  return now + 300_000;
};

export function createAtelierClaudeReader() {
  const inFlight = new Map<string, Promise<AtelierClaudeRead>>();
  const retryAtByIdentity = new Map<string, number>();
  let tail = Promise.resolve();

  const read = (file: AuthFileItem, context: ReadContext): Promise<AtelierClaudeRead> => {
    const identity = atelierClaudeIdentity(file);
    const existing = inFlight.get(identity);
    if (existing) return existing;

    let resolve!: (value: AtelierClaudeRead) => void;
    const result = new Promise<AtelierClaudeRead>((done) => {
      resolve = done;
    });
    inFlight.set(identity, result);
    const finish = (value: AtelierClaudeRead) => {
      if (inFlight.get(identity) === result) inFlight.delete(identity);
      resolve(value);
    };
    const run = async () => {
      if (!context.current() || !context.identityCurrent()) {
        finish({ status: 'stale', identity, file });
        return;
      }
      if ((retryAtByIdentity.get(identity) ?? 0) > Date.now()) {
        finish({ status: 'backoff', identity, file });
        return;
      }
      try {
        const authIndex = typeof file.authIndex === 'string' ? file.authIndex : '';
        if (!authIndex) throw new Error('missing auth index');
        const response = await context.connection.post<RecordValue>('/requests/api-call', {
          auth_index: authIndex,
          method: 'GET',
          url: CLAUDE_USAGE_URL,
          header: { ...CLAUDE_REQUEST_HEADERS, Accept: 'application/json' },
        });
        if (!context.current() || !context.identityCurrent()) {
          finish({ status: 'stale', identity, file });
          return;
        }
        const status = Number(response.status_code);
        if (status === 429) {
          retryAtByIdentity.set(identity, retryAt(response.header, Date.now()));
          throw new Error('quota unavailable');
        }
        if (status < 200 || status >= 300) throw new Error('quota unavailable');
        const raw = record(
          typeof response.body === 'string' ? JSON.parse(response.body) : response.body
        );
        const payload = sanitizeClaudeUsageResets(raw);
        const snapshot = normalizeClaudeUsageSnapshot(payload);
        if (!snapshot) throw new Error('quota unavailable');
        const observedAt = new Date().toISOString();
        const dollarWindows = snapshot.dollarWindows;
        const windows = buildClaudeQuotaWindows(payload, context.t).filter(
          (window) =>
            window.id !== 'cloud-session-credits' ||
            !dollarWindows.some((balance) => balance.key === 'iguana_necktie')
        );
        retryAtByIdentity.delete(identity);
        finish({
          status: 'success',
          identity,
          file,
          quota: {
            weekly: quotaWindow(payload.seven_day),
            short: quotaWindow(payload.five_hour),
            error: false,
          },
          card: {
            status: 'success',
            windows,
            extraUsage: snapshot.extraUsage,
            dollarWindows,
            observedAt,
            stale: false,
          },
        });
      } catch (error) {
        finish({ status: 'error', identity, file, error });
      }
    };
    tail = tail.then(run, run);
    return result;
  };

  return { read };
}
