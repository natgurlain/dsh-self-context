/**
 * What the Context pane shows: a client-visible Session projection folded from
 * the same events as the plugin's own state. DSH sends each new value to the
 * page. `view` keeps its reference while nothing the pane shows changed, so
 * tool results and other events send nothing.
 */

import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { emptyGraph, getNode, type GraphOp, type GraphState } from './graph.ts'
import { FOLD_EVENT, GRAPH_EVENT, LEGACY_EVENTS, type StepRef, stepLabel, UNFOLD_EVENT } from './projection.ts'
import { applyGraphEvent, applyStepEvent, emptySteps, graphStateSchema, type StepsState, stepsStateSchema } from './state.ts'

/** The projection's key: the page reads it with `useProjection('selfContext')`. */
export const VIEW_KEY = 'selfContext'

/** Most entries in the pane's list of changes. */
const MAX_CHANGES = 20

const noteSchema = z.object({
  id: z.string(),
  type: z.string(),
  content: z.string(),
  status: z.string().optional(),
  parents: z.array(z.string()),
  /** Steps the agent had taken when the note last changed. */
  step: z.number(),
})

const foldSchema = z.object({
  steps: z.array(z.string()),
  summary: z.string(),
  /** Characters of the original steps. */
  chars: z.number(),
  calls: z.array(z.string()),
})

const changeSchema = z.object({
  kind: z.enum(['add', 'edit', 'link', 'remove', 'restore', 'fold', 'unfold']),
  /** Note id, or the step labels. */
  subject: z.string(),
  text: z.string(),
  time: z.number(),
})

const viewSchema = z.object({
  /** Steps the agent has taken. */
  steps: z.number(),
  /** Live notes, in creation order. */
  notes: z.array(noteSchema),
  /** `steps` when the notes last changed; absent before the first note. */
  notesStep: z.number().optional(),
  folds: z.array(foldSchema),
  /** Times DSH replaced older history with a summary. */
  compactions: z.number(),
  /** Newest first. */
  changes: z.array(changeSchema),
})

export type SelfContextView = z.infer<typeof viewSchema>
type Change = z.infer<typeof changeSchema>

export interface ViewState {
  graph: GraphState
  steps: StepsState
  view: SelfContextView
}

const stateSchema: z.ZodType<ViewState> = z.object({ graph: graphStateSchema, steps: stepsStateSchema, view: viewSchema })

export const emptyView = (): ViewState => ({
  graph: emptyGraph(),
  steps: emptySteps(),
  view: { steps: 0, notes: [], folds: [], compactions: 0, changes: [] },
})

function withChanges(view: SelfContextView, added: Change[]): Change[] {
  return [...added.reverse(), ...view.changes].slice(0, MAX_CHANGES)
}

function afterGraph(state: ViewState, event: SessionEvent): ViewState {
  const graph = applyGraphEvent(state.graph, event)
  if (graph === state.graph) return state
  const { view } = state
  const ops = (event.data as { ops: GraphOp[] }).ops
  const touched = new Set(ops.map(op => op.id))
  const before = new Map(view.notes.map(note => [note.id, note.step]))
  const notes = graph.order.flatMap((id) => {
    const node = getNode(graph, id)
    if (node === undefined || node.removed) return []
    return [{
      id, type: node.type, content: node.content,
      ...node.status === undefined ? {} : { status: node.status },
      parents: node.parents,
      step: touched.has(id) ? view.steps : before.get(id) ?? view.steps,
    }]
  })
  const changes = withChanges(view, ops.map(op => ({
    kind: op.op, subject: op.id, text: getNode(graph, op.id)?.content ?? '', time: event.time,
  })))
  return { ...state, graph, view: { ...view, notes, notesStep: view.steps, changes } }
}

function afterFold(state: ViewState, event: SessionEvent, folding: boolean): ViewState {
  const steps = applyStepEvent(state.steps, event)
  const data = event.data as { steps: StepRef[]; summary?: string }
  const labels = data.steps.map(stepLabel)
  const infos = labels.flatMap(label => steps.steps[label] ?? [])
  const chars = (list: readonly string[]): number => list.reduce((sum, label) => sum + (steps.steps[label]?.chars ?? 0), 0)
  // An unfold may name some of the steps that were folded together.
  const kept = state.view.folds.flatMap((fold) => {
    const left = fold.steps.filter(label => !labels.includes(label))
    if (left.length === fold.steps.length) return [fold]
    if (left.length === 0) return []
    return [{ ...fold, steps: left, chars: chars(left), calls: left.flatMap(label => steps.steps[label]?.calls ?? []) }]
  })
  const summary = data.summary ?? ''
  const folds = folding ? [...kept, { steps: labels, summary, chars: chars(labels), calls: infos.flatMap(info => info.calls) }] : kept
  const changes = withChanges(state.view, [{ kind: folding ? 'fold' : 'unfold', subject: labels.join(', '), text: summary, time: event.time }])
  return { ...state, steps, view: { ...state.view, folds, changes } }
}

/**
 * Pure transition of the pane's state.
 * @param state - state after all prior events.
 * @param event - next committed event.
 * @returns the next state, or the same reference when unchanged.
 */
export function applyViewEvent(state: ViewState, event: SessionEvent): ViewState {
  switch (event.type) {
    case GRAPH_EVENT:
    case LEGACY_EVENTS.graph:
      return afterGraph(state, event)
    case FOLD_EVENT:
    case LEGACY_EVENTS.fold:
      return afterFold(state, event, true)
    case UNFOLD_EVENT:
    case LEGACY_EVENTS.unfold:
      return afterFold(state, event, false)
    case 'assistant/message': {
      const steps = applyStepEvent(state.steps, event)
      return { ...state, steps, view: { ...state.view, steps: steps.order.length } }
    }
    case 'tool/result': {
      const steps = applyStepEvent(state.steps, event)
      return steps === state.steps ? state : { ...state, steps }
    }
    default:
      // Named by another DSH package, so not in this package's event types.
      return (event.type as string) === 'compaction/summary'
        ? { ...state, view: { ...state.view, compactions: state.view.compactions + 1 } }
        : state
  }
}

export const viewProjection = {
  key: VIEW_KEY,
  stateSchema,
  stateVersion: 1,
  init: emptyView,
  apply: applyViewEvent,
  // Session lists do not show it, so they need not carry it.
  wire: { viewSchema, view: (state: ViewState): SelfContextView => state.view, summary: false },
}
