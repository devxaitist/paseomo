import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const server = join(import.meta.dir, '..', 'server')
const source = readFileSync(join(server, 'omo-extension.ts'), 'utf8')
writeFileSync(join(server, 'omo-extension-source.ts'), `export const omoExtensionSource = ${JSON.stringify(source)}\n`)
