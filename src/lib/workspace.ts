export type WorkspaceMode =
  | 'chat'
  | 'completion'
  | 'lab'
  | 'benchmark'
  | 'results'
  | 'reports'
  | 'models'
  | 'toolGuard'
  | 'settings'

export interface WorkspaceDefinition {
  label: string
  hash: string
  group: 'workspace' | 'explore'
}

export const WORKSPACES: Record<WorkspaceMode, WorkspaceDefinition> = {
  chat: { label: 'AI Chat', hash: '#/chat', group: 'workspace' },
  completion: { label: 'Text Completion', hash: '#/completion', group: 'workspace' },
  lab: { label: 'Advanced Lab', hash: '#/lab', group: 'workspace' },
  benchmark: { label: 'Benchmark Engine', hash: '#/benchmark', group: 'workspace' },
  results: { label: 'Results', hash: '#/results', group: 'workspace' },
  reports: { label: 'Reports', hash: '#/reports', group: 'workspace' },
  models: { label: 'Model Library', hash: '#/models', group: 'explore' },
  toolGuard: { label: 'Tool Guard', hash: '#/tool-guard', group: 'explore' },
  settings: { label: 'Settings', hash: '#/settings', group: 'explore' },
}

const MODE_BY_NAME: Record<string, WorkspaceMode> = {
  chat: 'chat',
  completion: 'completion',
  lab: 'lab',
  benchmark: 'benchmark',
  results: 'results',
  reports: 'reports',
  models: 'models',
  toolGuard: 'toolGuard',
  'tool-guard': 'toolGuard',
  settings: 'settings',
}

export function modeFromHash(hash: string): WorkspaceMode {
  const name = hash.replace(/^#\/?/, '').replace(/\/+$/, '')
  return MODE_BY_NAME[name] ?? 'chat'
}
