import { record as toRecord, type AccountQuota } from '@/features/atelier/atelierData';
import type { AuthFileCooldown, AuthFileCooldownSnapshot } from '@/types/authFile';

const REASON_KEYS: Record<string, string> = {
  quota: 'auth_files.cooldown_reason_quota',
  credential_quota: 'auth_files.cooldown_reason_credential_quota',
  cloudflare_challenge: 'auth_files.cooldown_reason_cloudflare_challenge',
  invalid_grant: 'auth_files.cooldown_reason_invalid_grant',
  unauthorized: 'auth_files.cooldown_reason_unauthorized',
  payment_required: 'auth_files.cooldown_reason_payment_required',
  not_found: 'auth_files.cooldown_reason_not_found',
  model_not_supported: 'auth_files.cooldown_reason_model_not_supported',
  transient_error: 'auth_files.cooldown_reason_transient_error',
};

export function cooldownReasonKey(reason: string): string {
  return Object.prototype.hasOwnProperty.call(REASON_KEYS, reason)
    ? REASON_KEYS[reason]
    : 'auth_files.cooldown_reason_unknown';
}

export function cooldownRemainingSeconds(
  record: AuthFileCooldown,
  receivedAtMs: number,
  nowMs: number
): number {
  // remaining_seconds is measured by the server. Never subtract a local wall clock
  // from retry_at, or infer a deadline from backoff_level. Clamp pre-receipt ticks.
  const elapsedMs = Math.max(0, nowMs - receivedAtMs);
  return Math.max(0, Math.ceil(record.remainingSeconds - elapsedMs / 1000));
}

export function summarizeCooldowns(snapshot: AuthFileCooldownSnapshot, nowMs: number) {
  const rows = (snapshot.records ?? []).map((record) => ({
    record,
    remainingSeconds: cooldownRemainingSeconds(record, snapshot.receivedAtMs, nowMs),
  }));
  const active = rows.filter((row) => row.remainingSeconds > 0);
  return {
    rows,
    modelCount: active.filter((row) => row.record.scope === 'model').length,
    credentialWide: active.some((row) => row.record.scope === 'credential'),
    earliestSeconds: active.length ? Math.min(...active.map((row) => row.remainingSeconds)) : 0,
  };
}

const LIMIT_CODES = ['credential_quota', 'rate_limit_error'];

function reportsUsageLimit(message: string): boolean {
  if (LIMIT_CODES.includes(message)) return true;
  const body = /^(?:credential_quota|429)?[\s:]*(\{[\s\S]*\})$/.exec(message)?.[1];
  if (!body) return false;
  try {
    return LIMIT_CODES.includes(String(toRecord(toRecord(JSON.parse(body)).error).type));
  } catch {
    return false;
  }
}

/**
 * Explains a Claude limit message only when a live reading or an active account-wide quota
 * cooldown confirms it. Everything else returns null so the original message stays visible.
 */
export function claudeLimitNotice(
  message: string,
  snapshot: AuthFileCooldownSnapshot | undefined,
  quota: AccountQuota | null,
  nowMs: number
): { key: string; at?: string } | null {
  if (!reportsUsageLimit(message)) return null;
  const resets = [quota?.short, quota?.weekly].flatMap((window) =>
    window?.remaining === 0 ? [window.resetsAt] : []
  );
  // The account is usable again only once its last exhausted window resets.
  const known = resets.filter((reset): reset is string => reset !== null);
  if (known.length && known.length === resets.length) {
    const at = known.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
    return { key: 'auth_files.claude_limit_resets', at };
  }
  const cooldown = (snapshot ? summarizeCooldowns(snapshot, nowMs).rows : [])
    .filter(
      (row) =>
        row.remainingSeconds > 0 &&
        row.record.scope === 'credential' &&
        row.record.reason === 'credential_quota'
    )
    .sort((a, b) => b.remainingSeconds - a.remainingSeconds)[0];
  // The proxy's retry time is not necessarily Claude's reset, so it has its own wording.
  if (cooldown) return { key: 'auth_files.claude_limit_retry', at: cooldown.record.retryAt };
  return resets.length ? { key: 'auth_files.claude_limit_unknown' } : null;
}
