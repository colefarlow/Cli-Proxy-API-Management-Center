import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthStore, useLanguageStore, useThemeStore } from '@/stores';

let pendingConnection: Promise<void> | null = null;
function connect() {
  if (!pendingConnection) {
    useLanguageStore.getState().setLanguage('en');
    useThemeStore.getState().setTheme('white');
    pendingConnection = useAuthStore
      .getState()
      .login({
        apiBase:
          window.proxyAtelier?.host === 'linuxbox2'
            ? 'http://linuxbox2:8317'
            : 'http://127.0.0.1:8317',
        // Public transport marker, not an authentication credential. Native code authenticates.
        managementKey: 'native-managed',
        rememberPassword: false,
      })
      .finally(() => {
        pendingConnection = null;
      });
  }
  return pendingConnection;
}

export function DesktopEntry({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const [phase, setPhase] = useState<'connecting' | 'idle' | 'failed'>('connecting');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!window.proxyAtelier) return;
    let mounted = true;
    void connect().then(
      () => {
        if (mounted) setPhase('idle');
      },
      () => {
        if (mounted) setPhase('failed');
      }
    );
    return () => {
      mounted = false;
    };
  }, [attempt]);
  if (!window.proxyAtelier || isAuthenticated) return children;
  const status = {
    connecting: 'atelier.loading',
    idle: 'common.disconnected',
    failed: 'atelier.boot_error',
  } as const;
  return (
    <div className="atelier-boot">
      <strong>Proxy Atelier</strong>
      <p role="status">{t(status[phase])}</p>
      {phase !== 'connecting' && (
        <>
          <button
            onClick={() => {
              setPhase('connecting');
              setAttempt((value) => value + 1);
            }}
          >
            {phase === 'failed' ? t('atelier.retry') : t('login.submit_button')}
          </button>
          <button
            onClick={() =>
              window.proxyAtelier?.switchHost(
                window.proxyAtelier.host === 'macbook' ? 'linuxbox2' : 'macbook'
              )
            }
          >
            {t('atelier.other_host')}
          </button>
        </>
      )}
    </div>
  );
}
