import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'

export type Hex64 = string & { readonly hex64: unique symbol }
export type OmoProtocolInfo = { agentDir: string; auth?: { launchId: string; serverNonce: Hex64; serverProof: Hex64 } }

export function parseOmoProtocolInfo(data: JsonValue): Result<OmoProtocolInfo, ParseError> {
  const info = asJsonObject(data)
  if (typeof info?.agentDir !== 'string')
    return { ok: false, error: { reason: 'get_protocol_info answer has no agentDir' } }
  if (info.auth === undefined) return { ok: true, value: { agentDir: info.agentDir } }
  const auth = asJsonObject(info.auth)
  const launchId = auth?.launch_id
  const serverNonce = auth?.server_nonce
  const serverProof = auth?.server_proof
  if (typeof launchId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(launchId)) {
    return { ok: false, error: { reason: 'get_protocol_info auth has no launch id in UUID form' } }
  }
  if (!isHex64(serverNonce) || !isHex64(serverProof)) {
    return { ok: false, error: { reason: 'get_protocol_info auth nonce or proof is not 64 lowercase hex characters' } }
  }
  return { ok: true, value: { agentDir: info.agentDir, auth: { launchId, serverNonce, serverProof } } }
}

function isHex64(value: JsonValue | undefined): value is Hex64 {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}
