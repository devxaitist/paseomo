import { describe, expect, test } from 'bun:test'
import { omoProjectDir, shardSocketPath } from './omo-paths'

describe('omoProjectDir', () => {
  test('names the project folder after the last path segment and the sha256 of the real path', () => {
    expect(omoProjectDir('/agent', '/private/tmp/paseomo-vector/work')).toBe('/agent/projects/work-3046d2032061')
  })
})

describe('shardSocketPath', () => {
  test('matches the fixed vectors in the OmO shard naming contract', () => {
    expect(shardSocketPath('/agent', '01a0e28d-40e4-7402-bac7-8de6e76ad84c')).toBe(
      '/agent/rpc/shards/p-6d410ba846ba1550.sock',
    )
    expect(shardSocketPath('/agent', '')).toBe('/agent/rpc/shards/p-3ba7290d74188485.sock')
  })
})
