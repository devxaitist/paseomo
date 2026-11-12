import { describe, expect, test } from 'bun:test'
import { parseOmoProtocolInfo } from './omo-protocol-info'

describe('parseOmoProtocolInfo', () => {
  test('reads the agent folder and the authentication challenge, and accepts a host without one', () => {
    expect<unknown>(parseOmoProtocolInfo({ agentDir: '/agent', protocolVersion: 1, auth: challenge })).toEqual({
      ok: true,
      value: { agentDir: '/agent', auth: { launchId, serverNonce: nonce, serverProof: proof } },
    })
    expect(parseOmoProtocolInfo({ agentDir: '/agent' })).toEqual({ ok: true, value: { agentDir: '/agent' } })
  })

  test('refuses a launch id that could leave the key folder and a proof that is not 64 lowercase hex characters', () => {
    expect(parseOmoProtocolInfo({ agentDir: '/agent', auth: { ...challenge, launch_id: '../../shards/x' } }).ok).toBe(
      false,
    )
    expect(
      parseOmoProtocolInfo({ agentDir: '/agent', auth: { ...challenge, server_proof: proof.toUpperCase() } }).ok,
    ).toBe(false)
  })
})

const launchId = '0a000000-0000-4000-8000-000000000001'
const nonce = 'ab'.repeat(32)
const proof = 'cd'.repeat(32)
const challenge = { launch_id: launchId, server_nonce: nonce, server_proof: proof }
