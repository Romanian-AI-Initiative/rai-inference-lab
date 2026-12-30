import { useLanguage } from '../i18n/useLanguage'
import { useAuthSession } from '../lib/useAuthSession'
import type { WorkspaceMode } from '../lib/workspace'
import { CpuIcon } from './icons'
import styles from './TopHeader.module.css'

interface TopHeaderProps {
  mode: WorkspaceMode
  gatewayOnline: boolean
  modelCount: number
}

export function TopHeader({ mode, gatewayOnline, modelCount }: TopHeaderProps) {
  const { language, setLanguage, t } = useLanguage()
  const auth = useAuthSession()
  const authLogin =
    auth.session?.authRequired === true && auth.session.authenticated ? auth.session.login : null
  const modelLabel = gatewayOnline
    ? t.common.discovered(modelCount)
    : t.common.noModel
  const statusLabel = gatewayOnline ? t.common.connected : t.common.disconnected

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
          title={
            gatewayOnline
              ? t.common.onlineHint
              : t.common.offlineHint
          }
        >
          <CpuIcon size={15} />
          {modelLabel}
        </span>
        <span
          className={`${styles.chip} ${gatewayOnline ? styles.onlineChip : styles.offlineChip}`}
          role="status"
          aria-label={
            gatewayOnline
              ? t.common.onlineStatus
              : t.common.offlineStatus
          }
        >
          <span className={gatewayOnline ? styles.onlineDot : styles.offlineDot} aria-hidden="true" />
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
