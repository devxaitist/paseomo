import * as fsPromises from 'node:fs/promises'
import { createConnection } from 'node:net'
import { type PluginServerContext, spawnProcess } from '@getpaseo/plugin/server'
import { connectOmoProvider } from './server/omo-provider'

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    id: 'omo',
    label: 'OmO',
    description: 'OmO Native from oh-my-openagent',
    command: ['omo'],
    connect: async (request) => connectOmoProvider(spawnProcess, createConnection, fsPromises, request),
  })
  return () => {}
}
