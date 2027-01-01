import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { claudeLimitNotice } from '../src/features/authFiles/cooldowns';

// The quota host binds CSS-module classes at import time, which Bun cannot render.
// Keep these source contracts small; browser checks cover the actual card interactions.
const source = readFileSync(
  new URL('../src/features/authFiles/components/AuthFileCard.tsx', import.meta.url),
  'utf8'
);
const styles = readFileSync(
  new URL('../src/features/authFiles/components/AuthFileCard.module.scss', import.meta.url),
  'utf8'
);

describe('auth file card presentation contract', () => {
  test('uses identity rather than logos or duplicate status badges', () => {
    expect(source).not.toContain('<img');
    expect(source).not.toContain('getAuthFileIcon');
    expect(source).not.toContain('stateBadge');
    expect(source).toContain('<h3');
    expect(source).toContain('{friendlyName || identity.primary}');
    expect(source).toContain('{identity.secondary}');
  });

  test('uses one footer toggle and credential-specific accessible names', () => {
    const header = source.split('<header')[1].split('</header>')[0];
    const footer = source.split('<footer')[1].split('</footer>')[0];
    expect(source.match(/<ToggleSwitch/g)).toHaveLength(1);
    expect(header).not.toContain('<ToggleSwitch');
    expect(header).toContain("ariaLabel={t('auth_files.card_select', { name: file.name })}");
    expect(header).not.toContain('aria-label=');
    expect(footer).toContain('<ToggleSwitch');
    expect(footer).toContain("t('auth_files.card_toggle', { name: file.name })");
    expect(footer).toContain('checked={!file.disabled}');
    expect(footer).toContain('statusUpdating[getAuthFileRefreshKey(file)] === true ||');
    expect(footer).toContain('isManualRefreshing');
    expect(footer).toContain('!isRuntimeOnly &&');
  });

  test('dims disabled card content but keeps the re-enable controls clear', () => {
    expect(source).toContain("file.disabled === true ? styles.cardDisabled : ''");
    expect(styles).toMatch(/\.cardDisabled\s*>\s*:not\(\.actions\)\s*\{\s*opacity:\s*0\.68;/);
    expect(styles).not.toMatch(/\.cardDisabled\s*\{[^}]*opacity:/);
  });

  test('uses a plain-text weight tooltip while preserving the details link', () => {
    expect(source).toContain("title={t('auth_files.weight_tooltip')}");
    expect(source).not.toContain("title={t('auth_files.weight_hint')}");
    const detailsSource = readFileSync(
      new URL('../src/features/authFiles/components/AuthFileDetailsSheet.tsx', import.meta.url),
      'utf8'
    );
    expect(detailsSource).toContain('i18nKey="auth_files.weight_hint"');

    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ru']) {
      const { auth_files: messages } = JSON.parse(
        readFileSync(new URL(`../src/i18n/locales/${locale}.json`, import.meta.url), 'utf8')
      ) as { auth_files: Record<string, string> };
      expect(messages.weight_tooltip).toBeTruthy();
      expect(messages.weight_tooltip).not.toMatch(/<[^>]+>/);
      expect(messages.weight_hint).toContain('<settingsLink>');
      expect(messages.weight_hint).toContain('</settingsLink>');
      expect(messages.weight_tooltip).toBe(messages.weight_hint.replace(/<\/?settingsLink>/g, ''));
    }
  });

  test('explains a Claude limit only when confirmed and keeps other failures raw', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    const soon = '2026-01-01T13:00:00Z';
    const later = '2026-01-03T12:00:00Z';
    const limit = '{"type":"error","error":{"type":"rate_limit_error","message":"Error"}}';
    const quota = (remaining: number, weeklyReset: string | null) => ({
      short: { remaining, resetsAt: soon },
      weekly: { remaining, resetsAt: weeklyReset },
      error: false,
    });
    const cooldown = (reason: string) => ({
      receivedAtMs: now,
      records: [{ scope: 'credential' as const, reason, retryAt: soon, remainingSeconds: 3600 }],
    });
    const paused = cooldown('credential_quota');
    const resets = { key: 'auth_files.claude_limit_resets', at: later };
    const retry = { key: 'auth_files.claude_limit_retry', at: soon };
    const unknown = { key: 'auth_files.claude_limit_unknown' };
    expect(claudeLimitNotice(limit, undefined, quota(0, later), now)).toEqual(resets);
    expect(claudeLimitNotice(limit, undefined, quota(0, null), now)).toEqual(unknown);
    for (const message of [limit, 'credential_quota', `credential_quota: ${limit}`]) {
      expect(claudeLimitNotice(message, paused, null, now)).toEqual(retry);
    }
    // Unconfirmed, elapsed, or different problems keep the original message.
    expect(claudeLimitNotice(limit, undefined, quota(20, later), now)).toBeNull();
    expect(claudeLimitNotice(limit, cooldown('unauthorized'), null, now)).toBeNull();
    expect(claudeLimitNotice(limit, paused, null, now + 3_600_000)).toBeNull();
    for (const message of [
      'invalid_grant',
      '{"error":{"type":"authentication_error","message":"rate_limit_error"}}',
      `unauthorized ${limit}`,
      '{broken}',
    ]) {
      expect(claudeLimitNotice(message, paused, quota(0, later), now)).toBeNull();
    }
  });

  test('retains individual management actions and warning detail', () => {
    for (const handler of [
      'onShowModels(file)',
      'onDownload(file.name)',
      'onManualRefresh(file)',
      'onCooldownReset(file)',
      'onOpenPrefixProxyEditor(file)',
      'onDelete(file.name)',
    ]) {
      expect(source).toContain(handler);
    }
    expect(source).toContain('rawStatusMessage && hasStatusWarning');
    expect(source).toContain('showManualRefreshButton');
    expect(source).toContain('file.disabled ||');
  });
});
