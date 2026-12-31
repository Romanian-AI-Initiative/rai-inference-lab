import { useLanguage } from '../i18n/useLanguage'
import { useAuthSession } from '../lib/useAuthSession'
import type { WorkspaceMode } from '../lib/workspace'
import { CpuIcon } from './icons'
import styles from './TopHeader.module.css'

interface TopHeaderProps {
  mode: WorkspaceMode
  gatewayReachable: boolean
  inferenceEnabled: boolean
  providersReachable: number
  modelCount: number
}

export function TopHeader({
  mode,
  gatewayReachable,
  inferenceEnabled,
  providersReachable,
  modelCount,
}: TopHeaderProps) {
  const { language, setLanguage, t } = useLanguage()
  const auth = useAuthSession()
  const authLogin =
    auth.session?.authRequired === true && auth.session.authenticated ? auth.session.login : null
  const modelLabel = gatewayReachable
    ? t.common.discovered(modelCount)
    : t.common.noModel
  const statusLabel = gatewayReachable ? t.common.connected : t.common.disconnected
  const inferenceLabel = !gatewayReachable
    ? t.common.inferenceUnavailable
    : inferenceEnabled
      ? t.common.inferenceOn
      : t.common.inferenceOff
  const inferenceState = !gatewayReachable ? 'unavailable' : inferenceEnabled ? 'enabled' : 'disabled'
  const providerState = !gatewayReachable
    ? 'unknown'
    : providersReachable > 0
      ? 'connected'
      : 'disconnected'
  const providerLabel =
    providerState === 'connected'
      ? t.common.providerConnected
      : providerState === 'unknown'
        ? t.common.providerUnknown
        : t.common.providerDisconnected
  const providerFailure = gatewayReachable && inferenceEnabled && providerState !== 'connected'

  return (
    <header className={styles.header}>
      <div className={styles.crumbs}>
        <span className={styles.crumbRoot}>{t.common.workspace}</span>
        <span className={styles.crumbSep} aria-hidden="true">
          /
        </span>
        <span className={styles.crumbCurrent} aria-current="page">
          {t.pages[mode]}
        </span>
      </div>

      <div className={styles.statusCluster}>
        <span
          className={styles.chip}
          title={gatewayReachable ? t.common.onlineHint : t.common.offlineHint}
          data-models={gatewayReachable ? 'reported' : 'unknown'}
        >
          <CpuIcon size={15} />
          {modelLabel}
        </span>
        <span
          className={`${styles.chip} ${gatewayReachable && inferenceEnabled ? styles.onlineChip : ''}`}
          title={inferenceLabel}
          role="status"
          data-inference={inferenceState}
        >
          <span
            className={gatewayReachable && inferenceEnabled ? styles.onlineDot : styles.neutralDot}
            aria-hidden="true"
          />
          {inferenceLabel}
        </span>
        <span
          className={`${styles.chip} ${
            providerState === 'connected'
              ? styles.onlineChip
              : providerFailure
                ? styles.offlineChip
                : ''
          }`}
          title={providerLabel}
          role="status"
          data-providers={providerState}
        >
          <span
            className={
              providerState === 'connected'
                ? styles.onlineDot
                : providerFailure
                  ? styles.offlineDot
                  : styles.neutralDot
            }
            aria-hidden="true"
          />
          {providerLabel}
        </span>
        <span
          className={`${styles.chip} ${gatewayReachable ? styles.onlineChip : styles.offlineChip}`}
          role="status"
          data-gateway={gatewayReachable ? 'online' : 'offline'}
          aria-label={gatewayReachable ? t.common.onlineStatus : t.common.offlineStatus}
        >
          <span className={gatewayReachable ? styles.onlineDot : styles.offlineDot} aria-hidden="true" />
          {statusLabel}
        </span>
        {authLogin !== null ? (
          <>
            <span className={styles.chip} title={t.auth.signedInAs(authLogin)}>
              {t.auth.signedInAs(authLogin)}
            </span>
            <button
              type="button"
              className={`${styles.chip} ${styles.signOut}`}
              onClick={() => void auth.logout()}
              disabled={auth.loggingOut}
            >
              {auth.loggingOut ? t.auth.signingOut : t.auth.signOut}
            </button>
          </>
        ) : null}
        <div className={`${styles.chip} ${styles.language}`} role="group" aria-label={t.common.language}>
          {(['ro', 'en'] as const).map((code) => {
            const name = code === 'ro' ? 'Română' : 'English'
            return (
              <button
                key={code}
                type="button"
                lang={code}
                title={name}
                aria-label={name}
                aria-pressed={language === code}
                onClick={() => setLanguage(code)}
              >
                {code.toUpperCase()}
              </button>
            )
          })}
        </div>
      </div>
    </header>
  )
}
