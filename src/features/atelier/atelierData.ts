import type { AuthFileItem } from '@/types/authFile';

export type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};

export interface QuotaWindow {
  remaining: number;
  resetsAt: string | null;
}
export interface AccountQuota {
  weekly: QuotaWindow | null;
  short: QuotaWindow | null;
  error: boolean;
  provider: 'claude' | 'codex';
  authIndex: string;
  connectionRevision: number;
  fileGeneration: number;
  credentialIdentity: string;
  checkedAt: string;
  checkedSequence: number;
  observedAt: string | null;
  observedSequence: number | null;
}
export interface HelperStatus {
  enabled: boolean;
  lastRun: string | null;
  lastStatus: string | null;
  lastReason?: string | null;
}
export interface SetupCheck {
  id: string;
  state: 'on' | 'off' | 'unknown';
  value: string;
  detailKey?: string;
  noteKey?: string;
}

export function quotaWindow(value: unknown): QuotaWindow | null {
  const data = record(value);
  const used = data.utilization ?? data.used_percent;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  const numericReset = typeof data.reset_at === 'number' ? data.reset_at * 1000 : NaN;
  const numericResetDate = Number.isFinite(numericReset) ? new Date(numericReset) : null;
  const reset =
    data.resets_at ??
    (numericResetDate && Number.isFinite(numericResetDate.getTime())
      ? numericResetDate.toISOString()
      : null);
  return {
    remaining: Math.max(0, Math.min(100, 100 - used)),
    resetsAt: typeof reset === 'string' && Number.isFinite(Date.parse(reset)) ? reset : null,
  };
}

export function codexQuota(rate: RecordValue): Pick<AccountQuota, 'weekly' | 'short'> {
  const windows = [record(rate.primary_window), record(rate.secondary_window)];
  return {
    weekly: quotaWindow(windows.find((window) => window.limit_window_seconds === 604800)),
    short: quotaWindow(windows.find((window) => window.limit_window_seconds === 18000)),
  };
}

export function summarizeAccounts(accounts: AuthFileItem[]) {
  const success = accounts.reduce((total, account) => total + (account.successCount ?? 0), 0);
  const failures = accounts.reduce((total, account) => total + (account.failureCount ?? 0), 0);
  const total = success + failures;
  return {
    active: accounts.filter((account) => !account.disabled).length,
    total,
    success,
    failures,
    successRate: total ? (success / total) * 100 : null,
  };
}

function priorityNote(helper: HelperStatus): string {
  if (!helper.enabled) return 'priority_helper_stopped';
  if (!helper.lastStatus || ['updated', 'unchanged'].includes(helper.lastStatus)) {
    return 'priority_no_recent_check';
  }
  switch (helper.lastReason) {
    case 'quota_read_failed':
      return 'priority_quota_read_failed';
    case 'incomplete_weekly_window':
    case 'invalid_weekly_utilization':
    case 'invalid_weekly_reset':
    case 'stale_or_naive_weekly_reset':
      return 'priority_quota_incomplete';
    case 'work_credential_unavailable':
      return 'priority_work_account_unavailable';
    case 'invalid_reserve_roles':
    case 'reserve_roles_unavailable':
    case 'reserve_proof_write_failed':
      return 'priority_reserve_check_failed';
    case 'priority_write_failed':
      return 'priority_update_failed';
    case 'priority_write_failed_rollback_incomplete':
      return 'priority_restore_failed';
    default:
      return 'priority_run_failed';
  }
}

export function recommendationChecks(
  config: RecordValue,
  accounts: AuthFileItem[],
  helper: HelperStatus | null
): SetupCheck[] {
  const routing = record(config.routing);
  const retries = record(routing.retry);
  const rounds = retries['request-retry'];
  const credentialCap = retries['max-retry-credentials'];
  const streaming = record(record(config.requests).streaming);
  const codex = accounts.filter(
    (account) => (account.provider ?? account.type) === 'codex' && !account.disabled
  );
  const check = (id: string, value: unknown, expected: unknown, display: string): SetupCheck => ({
    id,
    state: value === undefined ? 'unknown' : value === expected ? 'on' : 'off',
    value: display,
  });
  const booleanLabel = (value: unknown, invert = false) =>
    typeof value === 'boolean' ? ((invert ? !value : value) ? 'On' : 'Off') : '—';
  const helperAge = helper?.lastRun ? Date.now() - Date.parse(helper.lastRun) : NaN;
  const priorityVerified =
    helper?.enabled &&
    ['updated', 'unchanged'].includes(helper.lastStatus ?? '') &&
    helperAge > -60_000 &&
    helperAge < 35 * 60_000;
  return [
    {
      id: 'priority',
      state: helper === null ? 'unknown' : priorityVerified ? 'on' : 'off',
      value: '15 min',
      ...(helper && !priorityVerified ? { noteKey: priorityNote(helper) } : {}),
    },
    check('strategy', routing.strategy, 'fill-first', String(routing.strategy ?? '—')),
    check(
      'affinity',
      routing['session-affinity'] === undefined
        ? undefined
        : routing['session-affinity'] === true && routing['session-affinity-ttl'] === '12h',
      true,
      String(routing['session-affinity-ttl'] ?? '—')
    ),
    check(
      'subagents',
      routing['session-affinity-subagents'],
      true,
      booleanLabel(routing['session-affinity-subagents'])
    ),
    check(
      'rebind',
      routing['session-affinity-rebind-on'],
      'quota',
      String(routing['session-affinity-rebind-on'] ?? '—')
    ),
    {
      id: 'websockets',
      state: !codex.length
        ? 'unknown'
        : codex.every((account) => account.websockets === true)
          ? 'on'
          : 'off',
      value: 'Codex',
    },
    check(
      'cooldown',
      record(routing.cooldown)['disable-cooling'],
      false,
      booleanLabel(record(routing.cooldown)['disable-cooling'], true)
    ),
    {
      ...check(
        'retries',
        rounds === undefined
          ? undefined
          : rounds === 2 && (credentialCap === 3 || credentialCap === 4),
        true,
        `${String(rounds ?? '—')} / ${String(credentialCap ?? '—')}`
      ),
      ...(credentialCap === 4 ? { detailKey: 'detail_retries_four' } : {}),
    },
    check(
      'retrywait',
      retries['max-retry-interval'],
      10,
      `${String(retries['max-retry-interval'] ?? '—')}s`
    ),
    check(
      'heartbeat',
      streaming['keepalive-seconds'],
      15,
      `${String(streaming['keepalive-seconds'] ?? '—')}s`
    ),
    check(
      'bootstrap',
      streaming['bootstrap-retries'],
      1,
      String(streaming['bootstrap-retries'] ?? '—')
    ),
    check(
      'pretoken',
      streaming['send-keepalive-before-ft'],
      false,
      booleanLabel(streaming['send-keepalive-before-ft'])
    ),
  ];
}
