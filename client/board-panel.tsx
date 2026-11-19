import type { PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { useSubscription, useTabState, useWorkspace } from '@getpaseo/plugin/client'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { match } from 'ts-pattern'
import { z } from 'zod'
import type { BoardList, BoardRun, DagNodeState, DagRunStatus } from '../shared/board'
import { boardRunSubscription, boardRunsSubscription } from '../shared/board'
import type { Result } from '../shared/result'
import type { BoardView, NodeCard, NodeDetail, RpcState } from './board-view'
import { applyRpcAnswer, toBoardView } from './board-view'

export function BoardPanel(props: PluginWorkspacePanelProps) {
  const directory = useWorkspace(props.workspaceId, (workspace) => workspace.directory)
  const [selection, setSelection] = useTabState(props.tab, selectionSchema, {})
  const [list, setList] = useState<RpcState<BoardList>>({ kind: 'loading' })
  const [runResult, setRunResult] = useState<{ runId: string; run: RpcState<BoardRun> }>()
  const [listAttempt, setListAttempt] = useState(0)
  const [runAttempt, setRunAttempt] = useState(0)
  const [now, setNow] = useState(() => new Date())
  const { runId, nodeId } = selection
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), redrawMs)
    return () => clearInterval(timer)
  }, [])
  const view = toBoardView(
    directory,
    list,
    runId === undefined
      ? undefined
      : { runId, run: runResult?.runId === runId ? runResult.run : { kind: 'loading' }, nodeId },
    now,
  )
  useEffect(() => {
    if (view.kind === 'run_missing') setSelection({})
  }, [view.kind, setSelection])
  const styles = useMemo(() => boardStyles(props.theme, props.layout.compact), [props.theme, props.layout.compact])
  const colors = props.theme.colors
  const navigation = props.navigation
  const clearSelection = () => setSelection({})
  const backWhenSelected = runId === undefined ? undefined : clearSelection
  return (
    <View style={styles.screen}>
      {directory === null ? null : (
        <RunsFeed
          key={listAttempt}
          directory={directory}
          onAnswer={(answer) => setList((previous) => applyRpcAnswer(previous, answer))}
          onRetry={() => setListAttempt((attempt) => attempt + 1)}
        />
      )}
      {directory === null || runId === undefined ? null : (
        <RunFeed
          key={`${runId}:${runAttempt}`}
          directory={directory}
          runId={runId}
          onAnswer={(answer) =>
            setRunResult((previous) => ({
              runId,
              run: applyRpcAnswer(previous?.runId === runId ? previous.run : { kind: 'loading' }, answer),
            }))
          }
          onRetry={() => setRunAttempt((attempt) => attempt + 1)}
        />
      )}
      {'refreshFailure' in view && view.refreshFailure !== undefined ? (
        <Text style={styles.refreshWarning}>{`Could not refresh: ${view.refreshFailure}`}</Text>
      ) : null}
      {match(view)
        .with({ kind: 'no_directory' }, () => <Notice styles={styles} text="This workspace has no folder" />)
        .with({ kind: 'loading' }, () => <Notice styles={styles} text="Loading…" />)
        .with({ kind: 'failed' }, ({ reason }) => (
          <Notice styles={styles} title="Could not load workflow runs" text={reason} onBack={backWhenSelected} />
        ))
        .with({ kind: 'unavailable' }, ({ reason }) => (
          <Notice styles={styles} text={reason} onBack={backWhenSelected} />
        ))
        .with({ kind: 'list' }, ({ rows }) => (
          <ScrollView style={styles.screen}>
            {rows.length === 0 ? <Notice styles={styles} text="No workflow runs in this folder yet" /> : null}
            {rows.map((row) =>
              match(row)
                .with({ kind: 'run' }, (run) => (
                  <Pressable key={run.runId} style={styles.row} onPress={() => setSelection({ runId: run.runId })}>
                    <Text style={styles.rowTitle}>{run.title}</Text>
                    <Text style={[styles.rowMeta, { color: stateColor(colors, run.status) }]}>{run.status}</Text>
                    <Text style={styles.rowMeta}>{run.age}</Text>
                  </Pressable>
                ))
                .with({ kind: 'unreadable' }, (unreadable) => (
                  <View key={unreadable.runId} style={styles.row}>
                    <Text style={styles.rowTitle}>{unreadable.runId}</Text>
                    <Text style={[styles.rowMeta, { color: colors.statusDanger }]}>{unreadable.reason}</Text>
                  </View>
                ))
                .exhaustive(),
            )}
          </ScrollView>
        ))
        .with({ kind: 'run' }, (run) => {
          const { parentAgentId } = run
          return (
            <RunBoard
              run={run}
              compact={props.layout.compact}
              colors={colors}
              styles={styles}
              onBack={clearSelection}
              onOpenParent={
                parentAgentId === undefined || navigation === undefined
                  ? undefined
                  : () => navigation.openAgent({ agentId: parentAgentId })
              }
              onPickNode={(pickedNodeId) => setSelection({ runId: run.runId, nodeId: pickedNodeId })}
            />
          )
        })
        .with({ kind: 'run_unreadable' }, ({ runId, reason }) => (
          <Notice styles={styles} title={`Cannot read run ${runId}`} text={reason} onBack={clearSelection} />
        ))
        .with({ kind: 'run_missing' }, ({ runId }) => <Notice styles={styles} text={`Run ${runId} is gone`} />)
        .exhaustive()}
    </View>
  )
}

function RunBoard({
  run,
  compact,
  colors,
  styles,
  onBack,
  onOpenParent,
  onPickNode,
}: {
  run: Extract<BoardView, { kind: 'run' }>
  compact: boolean
  colors: Colors
  styles: BoardStyles
  onBack: () => void
  onOpenParent: (() => void) | undefined
  onPickNode: (nodeId: string | undefined) => void
}) {
  const detail = run.detail
  const columns = run.columns.map((column) => (
    <View key={column.index} style={styles.column}>
      <Text style={styles.columnTitle}>Wave {column.index}</Text>
      {column.nodes.map((node) => (
        <Pressable
          key={node.id}
          style={[styles.card, node.id === detail?.id ? styles.cardSelected : null]}
          onPress={() => onPickNode(node.id)}
        >
          <Text style={styles.cardLabel}>{node.label}</Text>
          <NodeFacts card={node} colors={colors} styles={styles} />
        </Pressable>
      ))}
    </View>
  ))
  const board = compact ? (
    <ScrollView style={styles.board} contentContainerStyle={styles.boardContent}>
      {columns}
    </ScrollView>
  ) : (
    <ScrollView style={styles.board}>
      <ScrollView horizontal contentContainerStyle={styles.boardContent}>
        {columns}
      </ScrollView>
    </ScrollView>
  )
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Pressable onPress={onBack}>
          <Text style={styles.control}>Back to runs</Text>
        </Pressable>
        <Text style={styles.title}>{run.title}</Text>
        <Text style={[styles.rowMeta, { color: stateColor(colors, run.status) }]}>{run.status}</Text>
        {onOpenParent ? (
          <Pressable onPress={onOpenParent}>
            <Text style={styles.control}>Open parent agent</Text>
          </Pressable>
        ) : null}
      </View>
      <View style={styles.body}>
        {compact && detail ? null : board}
        {detail ? (
          <NodeDetailView detail={detail} colors={colors} styles={styles} onClose={() => onPickNode(undefined)} />
        ) : null}
      </View>
    </View>
  )
}

function NodeDetailView({
  detail,
  colors,
  styles,
  onClose,
}: {
  detail: NodeDetail
  colors: Colors
  styles: BoardStyles
  onClose: () => void
}) {
  return (
    <ScrollView style={styles.detail} contentContainerStyle={styles.detailContent}>
      <View style={styles.detailHeader}>
        <Text style={styles.title}>{detail.label}</Text>
        <Pressable onPress={onClose}>
          <Text style={styles.control}>Close</Text>
        </Pressable>
      </View>
      <NodeFacts card={detail} colors={colors} styles={styles} />
      <Text style={styles.cardMeta}>Attempt {detail.attempt}</Text>
      {detail.dependencyLabels.length === 0 ? null : (
        <Text style={styles.cardMeta}>{`Depends on ${detail.dependencyLabels.join(', ')}`}</Text>
      )}
      {detail.failure === undefined ? null : (
        <>
          <Text style={[styles.heading, { color: colors.statusDanger }]}>Failed</Text>
          <Text style={styles.detailText}>{detail.failure}</Text>
        </>
      )}
      <Text style={styles.heading}>Task</Text>
      <Text style={styles.detailText}>{detail.prompt}</Text>
      {detail.stats.length === 0 ? null : <Text style={styles.heading}>Stats</Text>}
      {detail.stats.map((line) => (
        <Text key={line} style={styles.detailText}>
          {line}
        </Text>
      ))}
      {detail.output === undefined ? null : (
        <>
          <Text style={styles.heading}>{detail.output.truncated ? 'Partial output' : 'Output'}</Text>
          <Text style={styles.detailText}>{detail.output.text}</Text>
        </>
      )}
    </ScrollView>
  )
}

function NodeFacts({ card, colors, styles }: { card: NodeCard; colors: Colors; styles: BoardStyles }) {
  const liveness = match(card.liveness)
    .with('orphaned', () => ({ text: 'Disconnected', color: colors.statusDanger }))
    .with('unknown', () => ({ text: 'Not confirmed', color: colors.foregroundMuted }))
    .with('alive', undefined, () => undefined)
    .exhaustive()
  return (
    <>
      <Text style={[styles.cardMeta, { color: stateColor(colors, card.state) }]}>{card.state}</Text>
      {liveness ? <Text style={[styles.cardMeta, { color: liveness.color }]}>{liveness.text}</Text> : null}
      {card.agent === undefined ? null : <Text style={styles.cardMeta}>{card.agent}</Text>}
      {card.model === undefined ? null : <Text style={styles.cardMeta}>{card.model}</Text>}
      {card.elapsed === undefined ? null : <Text style={styles.cardMeta}>{card.elapsed}</Text>}
    </>
  )
}

function Notice({
  styles,
  title,
  text,
  onBack,
}: {
  styles: BoardStyles
  title?: string
  text: string
  onBack?: () => void
}) {
  return (
    <View style={styles.notice}>
      {onBack ? (
        <Pressable onPress={onBack}>
          <Text style={styles.control}>Back to runs</Text>
        </Pressable>
      ) : null}
      {title === undefined ? null : <Text style={styles.noticeTitle}>{title}</Text>}
      <Text style={styles.noticeText}>{text}</Text>
    </View>
  )
}

function RunsFeed({
  directory,
  onAnswer,
  onRetry,
}: {
  directory: string
  onAnswer: (answer: Result<BoardList, string>) => void
  onRetry: () => void
}) {
  const state = useSubscription(boardRunsSubscription, { directory }, (list) => onAnswer({ ok: true, value: list }))
  useEffect(() => {
    if (state.status !== 'error') return
    onAnswer({ ok: false, error: state.error.message })
    const timer = setTimeout(onRetry, retryMs)
    return () => clearTimeout(timer)
  }, [state])
  return null
}

function RunFeed({
  directory,
  runId,
  onAnswer,
  onRetry,
}: {
  directory: string
  runId: string
  onAnswer: (answer: Result<BoardRun, string>) => void
  onRetry: () => void
}) {
  const state = useSubscription(boardRunSubscription, { directory, runId }, (run) => onAnswer({ ok: true, value: run }))
  useEffect(() => {
    if (state.status !== 'error') return
    onAnswer({ ok: false, error: state.error.message })
    const timer = setTimeout(onRetry, retryMs)
    return () => clearTimeout(timer)
  }, [state])
  return null
}

function stateColor(colors: Colors, state: DagRunStatus | DagNodeState): string {
  return match(state)
    .with('scheduled', 'running', () => colors.accent)
    .with('paused', () => colors.statusWarning)
    .with('completed', () => colors.statusSuccess)
    .with('failed', () => colors.statusDanger)
    .with('pending', 'cancelled', 'skipped', () => colors.foregroundMuted)
    .exhaustive()
}

function boardStyles(theme: PluginWorkspacePanelProps['theme'], compact: boolean) {
  const { colors } = theme
  const gap = compact ? 8 : 12
  const padding = compact ? 12 : 16
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    notice: { padding, gap },
    noticeTitle: { color: colors.foreground, fontSize: 16, fontWeight: '600' },
    noticeText: { color: colors.foregroundMuted, fontSize: 14 },
    refreshWarning: { paddingHorizontal: padding, paddingVertical: 6, color: colors.statusWarning, fontSize: 13 },
    control: { color: colors.accent, fontSize: 14 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap,
      padding,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    rowTitle: { flex: 1, color: colors.foreground, fontSize: 15 },
    rowMeta: { color: colors.foregroundMuted, fontSize: 13 },
    header: {
      flexDirection: compact ? 'column' : 'row',
      alignItems: compact ? 'flex-start' : 'center',
      gap,
      padding,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.surface1,
    },
    title: { flex: 1, color: colors.foreground, fontSize: 17, fontWeight: '600' },
    body: { flex: 1, flexDirection: compact ? 'column' : 'row' },
    board: { flex: 1 },
    boardContent: { padding, gap },
    column: { width: compact ? undefined : 260, gap },
    columnTitle: { color: colors.foregroundMuted, fontSize: 13, fontWeight: '600', textTransform: 'uppercase' },
    card: {
      padding,
      gap: 4,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      backgroundColor: colors.surface1,
    },
    cardSelected: { backgroundColor: colors.surface2 },
    cardLabel: { color: colors.foreground, fontSize: 14, fontWeight: '600' },
    cardMeta: { color: colors.foregroundMuted, fontSize: 13 },
    detail: {
      flex: compact ? 1 : undefined,
      width: compact ? undefined : 320,
      borderLeftWidth: compact ? 0 : 1,
      borderLeftColor: colors.border,
      backgroundColor: colors.surface1,
    },
    detailContent: { padding, gap: 4 },
    detailHeader: { flexDirection: 'row', alignItems: 'center', gap },
    heading: { color: colors.foregroundMuted, fontSize: 13, fontWeight: '600', marginTop: gap },
    detailText: { color: colors.foreground, fontSize: 14 },
  } as const
}

const redrawMs = 2000
const retryMs = 2000
const selectionSchema = z.object({ runId: z.string().optional(), nodeId: z.string().optional() })

type Colors = PluginWorkspacePanelProps['theme']['colors']
type BoardStyles = ReturnType<typeof boardStyles>
