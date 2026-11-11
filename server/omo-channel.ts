export type OmoRequestError = { kind: 'closed' } | { kind: 'failed'; reason: string }
export type OmoChannelClose = { kind: 'exited'; code: number | null; stderrTail?: string } | { kind: 'disconnected' }
