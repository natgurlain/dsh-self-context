/**
 * Durable event declarations and pure message projections for Self-Context
 * history management (the T operator): Fold replaces one complete interaction
 * step — its assistant message plus every paired tool result — with a short
 * summary note; Unfold restores the original step losslessly.
 *
 * The session log is never rewritten. A fold is a `self-context/fold` event
 * interpreted by a registered `SessionMessageProjection`, exactly like the
 * first-party image-offload plugin, so live sessions, resume, fork and detached
 * replay all reconstruct the same model-visible history.
 *
 * This module is browser-safe and free of host-only imports so detached readers
 * can pass `selfContextProjections` to `foldSurface()`.
 */

import type { AssistantMessage, ContentBlock, Message, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionMessageProjection, SessionMessageProjectionContext } from '@deepseek-ai/dsh-session/surface'
import type { GraphOp } from './graph.ts'

/** Identifies one interaction step: one model call plus the tools it requested. */
export interface StepRef {
  turn: number
  step: number
}

/**
 * Event names. DSH reads a session back from disk only if each event type is
 * one it knows or is marked ignorable, so these are DSH plugin records
 * (`appendPluginRecord`, `plugin:<package>/<name>`, ignorable). The
 * `self-context/*` names were written by 0.1.0 and 0.1.1; they are still read
 * for sessions loaded in memory, but a log holding them cannot be reopened.
 */
export const GRAPH_EVENT = 'plugin:dsh-self-context/graph'
export const FOLD_EVENT = 'plugin:dsh-self-context/fold'
export const UNFOLD_EVENT = 'plugin:dsh-self-context/unfold'
export const LEGACY_EVENTS = { graph: 'self-context/graph', fold: 'self-context/fold', unfold: 'self-context/unfold' } as const

declare module '@deepseek-ai/dsh-session/types' {
  /** What `appendPluginRecord` writes for this plugin. */
  interface PluginRecordMap {
    'plugin:dsh-self-context/graph': { ops: GraphOp[] }
    'plugin:dsh-self-context/fold': { steps: StepRef[]; summary: string }
    'plugin:dsh-self-context/unfold': { steps: StepRef[] }
  }
  interface SessionEventMap {
    'plugin:dsh-self-context/graph': { ops: GraphOp[] }
    /** @messageProjection */
    'plugin:dsh-self-context/fold': { steps: StepRef[]; summary: string }
    /** @messageProjection */
    'plugin:dsh-self-context/unfold': { steps: StepRef[] }
    /** Normalized working-graph operations from one context_graph call. Log-only; replay folds them in order. */
    'self-context/graph': { ops: GraphOp[] }
    /**
     * Hide complete interaction steps behind a model-written summary. The assistant
     * message and its tool results keep their surface positions and identities.
     * @messageProjection
     */
    'self-context/fold': { steps: StepRef[]; summary: string }
    /**
     * Restore previously folded steps to their original logged messages.
     * @messageProjection
     */
    'self-context/unfold': { steps: StepRef[] }
  }
}

/** Marker opening every folded assistant note; also how a fold is recognized. */
export const FOLD_MARK = '[Folded step '

/** Model-facing step label, e.g. `3.2`. */
export function stepLabel(ref: StepRef): string {
  return `${ref.turn}.${ref.step}`
}

/**
 * Parse a model-facing step label.
 * @param label - text like `3.2`.
 * @returns the step reference, or undefined when malformed.
 */
export function parseStepLabel(label: string): StepRef | undefined {
  const match = /^\s*(\d{1,9})\.(\d{1,9})\s*$/.exec(label)
  if (match === null) return undefined
  return { turn: Number(match[1]), step: Number(match[2]) }
}

/** Whether a projected assistant message is currently a fold note. */
export function isFoldNote(message: Message | null | undefined): boolean {
  const first = message?.content[0]
  return message?.role === 'assistant' && first?.type === 'text' && first.text.startsWith(FOLD_MARK)
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as object)) freeze(child)
  }
  return value
}

/** Surface members of one step, in surface order. */
export interface StepMembers {
  assistantSeq: SessionSeq
  assistant: AssistantMessage
  tools: { seq: SessionSeq; message: ToolResultMessage }[]
}

type EventReader = (seq: SessionSeq) => SessionEvent | undefined

/**
 * Collect the current surface nodes belonging to each step, keyed by label.
 * Only steps that produced an assistant message are returned.
 * @param nodes - current surface sequences in model order.
 * @param read - event lookup by sequence.
 * @returns members of every step present on the surface, in surface order.
 */
export function collectSteps(nodes: readonly SessionSeq[], read: EventReader): Map<string, StepMembers> {
  const steps = new Map<string, StepMembers>()
  const orphanTools = new Map<string, { seq: SessionSeq; message: ToolResultMessage }[]>()
  for (const seq of nodes) {
    const event = read(seq)
    if (event?.type === 'assistant/message') {
      const label = stepLabel(event.data)
      steps.set(label, { assistantSeq: seq, assistant: event.data.message, tools: orphanTools.get(label) ?? [] })
      orphanTools.delete(label)
    } else if (event?.type === 'tool/result') {
      const label = stepLabel(event.data)
      const entry = { seq, message: event.data.message }
      const members = steps.get(label)
      if (members === undefined) orphanTools.set(label, [...orphanTools.get(label) ?? [], entry])
      else members.tools.push(entry)
    }
  }
  return steps
}

/**
 * Explain why a step cannot be folded, or return undefined when it can.
 * A step folds only when every tool call it made has its result on the surface,
 * which also excludes the step still waiting for the current tool call.
 * @param members - the step's surface members with original messages.
 * @returns a reason, or undefined.
 */
export function foldBlocker(members: StepMembers): string | undefined {
  const calls = members.assistant.content.filter(block => block.type === 'tool-call')
  const results = new Set(members.tools.map(tool => tool.message.toolCallId))
  for (const call of calls) {
    if (!results.has(call.id)) return 'it is still running or lost a tool result'
  }
  return undefined
}

function contextReader(context: SessionMessageProjectionContext): EventReader {
  return seq => context.events[seq - context.baseSeq]
}

function current(context: SessionMessageProjectionContext, seq: SessionSeq, original: Message): Message {
  return context.messages.get(seq) ?? original
}

function validRefs(value: unknown, type: string): StepRef[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${type}: steps must be a nonempty array`)
  const seen = new Set<string>()
  return value.map((item: unknown) => {
    const ref = item as Partial<StepRef> | null
    if (typeof ref !== 'object' || ref === null || !Number.isSafeInteger(ref.turn) || !Number.isSafeInteger(ref.step)
      || (ref.turn as number) < 0 || (ref.step as number) < 0) {
      throw new Error(`${type}: each step must be { turn, step } with non-negative integers`)
    }
    const label = stepLabel(ref as StepRef)
    if (seen.has(label)) throw new Error(`${type}: duplicate step ${label}`)
    seen.add(label)
    return { turn: ref.turn as number, step: ref.step as number }
  })
}

function foldedAssistant(original: AssistantMessage, text: string): AssistantMessage {
  // Calls stay paired with their results so every provider accepts the history;
  // arguments collapse to `{}`, which adapters already use for unusable history.
  const calls: ContentBlock[] = original.content
    .filter(block => block.type === 'tool-call')
    .map(block => ({ ...block, arguments: '{}' }))
  // Thinking signatures describe the original blocks; drop them with those blocks.
  const { replayState: _dropped, ...source } = original.source as AssistantMessage['source'] & { replayState?: unknown }
  return freeze({ ...original, source: source as AssistantMessage['source'], content: [{ type: 'text', text }, ...calls] })
}

function foldedTool(original: ToolResultMessage, anchor: string): ToolResultMessage {
  return freeze({ ...original, content: [{ type: 'text', text: `[Result folded into step ${anchor}.]` }] })
}

/** Pure interpretation of a fold. */
function foldProjectionFor<T extends 'self-context/fold' | 'plugin:dsh-self-context/fold'>(type: T): SessionMessageProjection<T> {
  return {
  type,
  project(event, context) {
    const data = event.data as { steps?: unknown; summary?: unknown }
    if (typeof data !== 'object' || data === null || typeof data.summary !== 'string' || data.summary.trim().length === 0) {
      throw new Error('self-context/fold: summary must be a nonempty string')
    }
    const refs = validRefs(data.steps, 'self-context/fold')
    const steps = collectSteps(context.nodes, contextReader(context))
    const anchor = stepLabel(refs[0] as StepRef)
    const out = new Map<SessionSeq, Message>()
    refs.forEach((ref, index) => {
      const label = stepLabel(ref)
      const members = steps.get(label)
      if (members === undefined) throw new Error(`self-context/fold: step ${label} is not on the current surface`)
      if (isFoldNote(current(context, members.assistantSeq, members.assistant))) {
        throw new Error(`self-context/fold: step ${label} is already folded`)
      }
      const blocker = foldBlocker(members)
      if (blocker !== undefined) throw new Error(`self-context/fold: step ${label} cannot fold because ${blocker}`)
      const restore = `Restore with context_history op="unfold" steps=["${label}"].`
      const text = index === 0
        ? `${FOLD_MARK}${label}] ${data.summary as string} [Original text, reasoning, tool calls and results hidden. ${restore}]`
        : `${FOLD_MARK}${label}] Covered by the summary at step ${anchor}. [${restore}]`
      out.set(members.assistantSeq, foldedAssistant(members.assistant, text))
      for (const tool of members.tools) out.set(tool.seq, foldedTool(tool.message, anchor))
    })
    return out
  },
  }
}

/** Pure interpretation of an unfold. */
function unfoldProjectionFor<T extends 'self-context/unfold' | 'plugin:dsh-self-context/unfold'>(type: T): SessionMessageProjection<T> {
  return {
  type,
  project(event, context) {
    const refs = validRefs((event.data as { steps?: unknown }).steps, 'self-context/unfold')
    const steps = collectSteps(context.nodes, contextReader(context))
    const out = new Map<SessionSeq, Message>()
    for (const ref of refs) {
      const label = stepLabel(ref)
      const members = steps.get(label)
      if (members === undefined) throw new Error(`self-context/unfold: step ${label} is not on the current surface`)
      if (!isFoldNote(current(context, members.assistantSeq, members.assistant))) {
        throw new Error(`self-context/unfold: step ${label} is not folded`)
      }
      // The log keeps the originals; restoring them is lossless.
      out.set(members.assistantSeq, members.assistant)
      for (const tool of members.tools) out.set(tool.seq, tool.message)
    }
    return out
  },
  }
}

/** Every projection this plugin owns, for registration and detached replay. */
export const foldProjection = foldProjectionFor(FOLD_EVENT)
export const unfoldProjection = unfoldProjectionFor(UNFOLD_EVENT)
/** Every projection this plugin owns, for registration and detached replay (the 0.1.x names too). */
export const selfContextProjections = [foldProjection, unfoldProjection, foldProjectionFor(LEGACY_EVENTS.fold), unfoldProjectionFor(LEGACY_EVENTS.unfold)] as const
