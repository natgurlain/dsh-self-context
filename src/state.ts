/**
 * Host-only Session projection units. dsh forbids new synchronous reads of
 * historical events, so the plugin folds what its tools need — the working
 * graph and a per-step index — incrementally from committed events, and reads
 * that state after resume or fork without scanning the log.
 */

import { z } from 'zod'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { applyOne, cloneGraph, emptyGraph, type GraphNode, type GraphOp, type GraphState } from './graph.ts'
import { FOLD_EVENT, GRAPH_EVENT, LEGACY_EVENTS, type StepRef, stepLabel, UNFOLD_EVENT } from './projection.ts'

/** What the history tool knows about one step. */
export interface StepInfo {
  turn: number
  step: number
  /** Surface sequence of the step's assistant message. */
  assistantSeq: number
  /** Surface sequences of its tool results. */
  toolSeqs: number[]
  /** Tool calls the step requested, as short `name args` previews. */
  calls: string[]
  /** Call ids still waiting for a result. */
  pending: string[]
  /** Model-visible characters in the original step. */
  chars: number
  /** Summary note while folded. */
  folded?: string | undefined
}

/** Step index state: labels in log order. */
export interface StepsState {
  order: string[]
  steps: Record<string, StepInfo>
}

const graphNodeSchema = z.object({
  id: z.string(),
  type: z.string(),
  content: z.string(),
  status: z.string().optional(),
  parents: z.array(z.string()),
  v: z.number(),
  removed: z.boolean(),
}) satisfies z.ZodType<GraphNode>

export const graphStateSchema: z.ZodType<GraphState> = z.object({
  nodes: z.record(z.string(), graphNodeSchema),
  order: z.array(z.string()),
})

const stepInfoSchema = z.object({
  turn: z.number(),
  step: z.number(),
  assistantSeq: z.number(),
  toolSeqs: z.array(z.number()),
  calls: z.array(z.string()),
  pending: z.array(z.string()),
  chars: z.number(),
  folded: z.string().optional(),
}) satisfies z.ZodType<StepInfo>

export const stepsStateSchema: z.ZodType<StepsState> = z.object({
  order: z.array(z.string()),
  steps: z.record(z.string(), stepInfoSchema),
})

/** Model-visible characters of message content. */
export function contentChars(content: readonly ContentBlock[]): number {
  let total = 0
  for (const block of content) {
    if (block.type === 'text' || block.type === 'reasoning') total += block.text.length
    else if (block.type === 'tool-call') total += block.name.length + block.arguments.length
  }
  return total
}

function preview(name: string, args: string): string {
  const compact = args.replace(/\s+/g, ' ')
  return `${name} ${compact.length > 80 ? `${compact.slice(0, 79)}…` : compact}`
}

/**
 * Pure transition of the working graph unit.
 * @param state - graph after all prior events.
 * @param event - next committed event.
 * @returns the next graph, or the same reference when unchanged.
 */
export function applyGraphEvent(state: GraphState, event: SessionEvent): GraphState {
  if (event.type !== GRAPH_EVENT && event.type !== LEGACY_EVENTS.graph) return state
  const ops = (event.data as { ops?: GraphOp[] }).ops ?? []
  if (ops.length === 0) return state
  const next = cloneGraph(state)
  for (const op of ops) applyOne(next, op)
  return next
}

/**
 * Pure transition of the step index unit.
 * @param state - index after all prior events.
 * @param event - next committed event.
 * @returns the next index, or the same reference when unchanged.
 */
export function applyStepEvent(state: StepsState, event: SessionEvent): StepsState {
  switch (event.type) {
    case 'assistant/message': {
      const label = stepLabel(event.data)
      const calls = event.data.message.content.filter(block => block.type === 'tool-call')
      const info: StepInfo = {
        turn: event.data.turn,
        step: event.data.step,
        assistantSeq: event.seq,
        toolSeqs: [],
        calls: calls.map(call => preview(call.name, call.arguments)),
        pending: calls.map(call => call.id),
        chars: contentChars(event.data.message.content),
      }
      return {
        order: Object.hasOwn(state.steps, label) ? state.order : [...state.order, label],
        steps: { ...state.steps, [label]: info },
      }
    }
    case 'tool/result': {
      const label = stepLabel(event.data)
      const info = state.steps[label]
      if (info === undefined) return state
      return {
        order: state.order,
        steps: {
          ...state.steps,
          [label]: {
            ...info,
            toolSeqs: [...info.toolSeqs, event.seq],
            pending: info.pending.filter(id => id !== event.data.message.toolCallId),
            chars: info.chars + contentChars(event.data.message.content),
          },
        },
      }
    }
    case FOLD_EVENT:
    case UNFOLD_EVENT:
    case LEGACY_EVENTS.fold:
    case LEGACY_EVENTS.unfold: {
      const steps = { ...state.steps }
      const data = event.data as { steps: StepRef[]; summary?: string }
      const summary = event.type === FOLD_EVENT || event.type === LEGACY_EVENTS.fold ? data.summary : undefined
      data.steps.forEach((ref, index) => {
        const label = stepLabel(ref)
        const info = steps[label]
        if (info === undefined) return
        const { folded: _previous, ...rest } = info
        steps[label] = summary === undefined
          ? rest
          : { ...rest, folded: index === 0 ? summary : `see step ${stepLabel(data.steps[0]!)}` }
      })
      return { order: state.order, steps }
    }
    default:
      return state
  }
}

export const emptySteps = (): StepsState => ({ order: [], steps: {} })
export { emptyGraph }
