import type { QuotaState } from './quota'

export type { QuotaState }

declare module 'orca' {
  interface PluginRequests {
    'quota.get': { output: QuotaState }
    'quota.refresh': { output: QuotaState }
  }
  interface PluginPanelEvents {
    'quota.changed': QuotaState
  }
}
