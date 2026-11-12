import type { PluginClientContext } from '@getpaseo/plugin/client'
import { BoardPanel } from './client/board-panel'

export default function contribute(client: PluginClientContext) {
  const removeBoardPanel = client.addWorkspacePanel({
    id: 'workflows',
    title: 'Workflows',
    icon: 'Workflow',
    Component: BoardPanel,
  })
  return () => removeBoardPanel()
}
