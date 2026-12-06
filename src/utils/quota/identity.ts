import type { AuthFileItem } from '@/types';
import { normalizeRecentRequestAuthIndex } from '@/utils/recentRequests';
import { isClaudeFile, isDevinFile, isPluginQuotaFile } from './validators';

const QUOTA_IDENTITY_SEPARATOR = '\0';

/**
 * Devin and backend quota providers can expose multiple credential identities
 * from one physical file, distinguished by auth_index.
 */
export function getQuotaCacheKey(file: AuthFileItem): string {
  if (isClaudeFile(file)) {
    const authIndex = normalizeRecentRequestAuthIndex(file.authIndex);
    return `${file.name}${QUOTA_IDENTITY_SEPARATOR}${authIndex ?? ''}${QUOTA_IDENTITY_SEPARATOR}${getQuotaSourceIdentity(file)}`;
  }
  if (!isDevinFile(file) && !isPluginQuotaFile(file)) return file.name;
  const authIndex = normalizeRecentRequestAuthIndex(file.authIndex);
  return `${file.name}${QUOTA_IDENTITY_SEPARATOR}${authIndex ?? ''}`;
}

/** Safe account metadata used to prevent same-file credential replacements from sharing quota. */
export function getQuotaSourceIdentity(file: AuthFileItem): string {
  const provider = String(file.provider ?? file.type ?? '')
    .trim()
    .toLowerCase();
  const email = typeof file.email === 'string' ? file.email.trim().toLowerCase() : '';
  const projectId = typeof file.projectId === 'string' ? file.projectId.trim() : '';
  const fileVersion = `${String(file.modified ?? '')}:${String(file.size ?? '')}`;
  return `${provider}${QUOTA_IDENTITY_SEPARATOR}${email}${QUOTA_IDENTITY_SEPARATOR}${projectId}${QUOTA_IDENTITY_SEPARATOR}${fileVersion}`;
}

/** Disambiguate same-name cards without ever falling back to account (a secret). */
export function getQuotaDisplayName(file: AuthFileItem): string {
  if (!isDevinFile(file) && !isPluginQuotaFile(file)) return file.name;
  const identity = file.email?.trim() || normalizeRecentRequestAuthIndex(file.authIndex);
  return identity ? `${file.name} · ${identity}` : file.name;
}

/** Resolve a cache identity back to the physical filename used by file mutations. */
export function getQuotaCacheFileName(key: string): string {
  const separatorIndex = key.indexOf(QUOTA_IDENTITY_SEPARATOR);
  return separatorIndex === -1 ? key : key.slice(0, separatorIndex);
}
