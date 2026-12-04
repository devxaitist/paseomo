import type { ProviderPermissionResponse } from '@getpaseo/plugin/server/provider'
import type { LaunchError, OmoChannelClose, OmoReadError, OmoRequestError } from './omo-channel'
import type { OmoEvent } from './omo-line'

export type SessionInput =
  | { kind: 'prompt_sent'; clientMessageId: string; text: string }
  | { kind: 'prompt_failed'; clientMessageId: string; error: OmoRequestError }
  | { kind: 'prompt_handled'; clientMessageId: string }
  | { kind: 'omo_event'; event: OmoEvent }
  | { kind: 'ui_answered'; requestId: string; response: ProviderPermissionResponse }
  | { kind: 'ui_timed_out'; requestId: string }
  | { kind: 'channel_closed'; close: OmoChannelClose }
  | { kind: 'relaunched' }
  | { kind: 'relaunch_failed'; clientMessageId: string; error: LaunchError | OmoReadError }
