import * as fsPromises from 'node:fs/promises'
import { createConnection } from 'node:net'
import { execCommand, type PluginServerContext, spawnProcess } from '@getpaseo/plugin/server'
import type { ProviderLaunch } from '@getpaseo/plugin/server/provider'
import { createOmoBoard } from './server/omo-board'
import { connectOmoProvider } from './server/omo-provider'
import type { ParentState } from './server/omo-task'
import { boardRunRpc, boardRunsRpc } from './shared/board'

export default function contribute(server: PluginServerContext) {
  const parents = new Map<string, ParentState>()
  let latestLaunch: ProviderLaunch | undefined
  const board = createOmoBoard(execCommand, createConnection, fsPromises, parents, () => latestLaunch)
  server.registerProvider({
    id: 'omo',
    label: 'OmO',
    description: 'OmO Native from oh-my-openagent',
    command: ['omo'],
    connect: async (request) => {
      latestLaunch = request.launch ?? latestLaunch
      return connectOmoProvider(spawnProcess, createConnection, fsPromises, parents, request)
    },
  })
  server.handle(boardRunsRpc, ({ directory }) => board.runs(directory))
  server.handle(boardRunRpc, ({ directory, runId }) => board.run(directory, runId))
  return () => {}
}
