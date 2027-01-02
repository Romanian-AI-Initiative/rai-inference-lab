import wordmark from '../../server/branding/rai.png'
import { useLanguage } from '../i18n/useLanguage'
import { WORKSPACES, type WorkspaceMode } from '../lib/workspace'
import {
  ActivityIcon,
  BenchmarkIcon,
  ChatIcon,
  InfoIcon,
  LabIcon,
  LibraryIcon,
  ReportIcon,
  SettingsIcon,
  ShieldIcon,
  SparkIcon,
} from './icons'
import styles from './Sidebar.module.css'

interface SidebarProps {
  activeMode: WorkspaceMode
}

const WORKSPACE_ORDER: WorkspaceMode[] = ['chat', 'completion', 'lab', 'benchmark', 'results', 'reports']
const EXPLORE_ORDER: WorkspaceMode[] = ['models', 'toolGuard', 'settings']

const MODE_ICONS = {
  chat: ChatIcon,
  completion: SparkIcon,
  lab: LabIcon,
  benchmark: BenchmarkIcon,
  results: ActivityIcon,
  reports: ReportIcon,
  models: LibraryIcon,
  toolGuard: ShieldIcon,
  settings: SettingsIcon,
} as const

function NavGroup({
  label,
  modes,
  activeMode,
}: {
  label: string
  modes: readonly WorkspaceMode[]
  activeMode: WorkspaceMode
}) {
  const { t } = useLanguage()
  return (
    <div className={styles.group}>
      <p className={styles.groupLabel}>{label}</p>
      <ul className={styles.list}>
        {modes.map((mode) => {
          const Icon = MODE_ICONS[mode]
          const active = activeMode === mode
          return (
            <li key={mode}>
              <a
                href={WORKSPACES[mode].hash}
                className={`${styles.item} ${active ? styles.itemActive : ''}`}
                aria-current={active ? 'page' : undefined}
              >
                <Icon size={18} className={styles.itemIcon} />
                <span>{t.pages[mode]}</span>
              </a>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export function Sidebar({ activeMode }: SidebarProps) {
  const { t } = useLanguage()
  return (
    <aside className={styles.sidebar}>
      <div className={styles.brand}>
        <img src={wordmark} alt="" width="60" height="25" />
        <div className={styles.brandText}>
          <span className={styles.brandName}>RAI Inference Lab</span>
          <span className={styles.brandMeta}>{t.common.brand}</span>
        </div>
      </div>

      <nav className={styles.nav} aria-label={t.common.primary}>
        <NavGroup label={t.common.workspace} modes={WORKSPACE_ORDER} activeMode={activeMode} />
        <NavGroup label={t.common.explore} modes={EXPLORE_ORDER} activeMode={activeMode} />
      </nav>

      <div className={styles.footer}>
        <p className={styles.notice}>
          <InfoIcon size={15} />
          <span>
            <strong>{t.common.concept}</strong> — {t.common.disclaimer}
          </span>
        </p>
      </div>
    </aside>
  )
}
