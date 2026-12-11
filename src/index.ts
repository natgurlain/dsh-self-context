/**
 * Self-Context for DeepSeek Harness: graph-based context self-management
 * (Wang et al., arXiv:2612.01681) as an in-process dsh plugin.
 *
 * - `context_graph` edits the working graph G_t; the latest graph is shown to the
 *   model as dynamic session context and survives folds and compaction.
 * - `context_history` lists, folds and unfolds whole interaction steps, building
 *   the critical history F_t; folds are logged message projections, so the raw
 *   history H_t stays in the session log and unfold is lossless.
 *
 * @module dsh-self-context
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { applyGraphOps, cloneGraph, getNode, GRAPH_OPS, type GraphState, readGraphOps, serializeGraph } from './graph.ts'
import { FOLD_EVENT, GRAPH_EVENT, parseStepLabel, selfContextProjections, type StepRef, stepLabel, UNFOLD_EVENT } from './projection.ts'
import { GRAPH_CONTEXT_HEADER, PROTOCOL } from './prompt.ts'
import {
  applyGraphEvent, applyStepEvent, emptyGraph, emptySteps, graphStateSchema, type StepInfo, type StepsState, stepsStateSchema,
} from './state.ts'
import { viewProjection } from './view.ts'

export * from './graph.ts'
export * from './projection.ts'
export { VIEW_KEY, type SelfContextView } from './view.ts'
export { GRAPH_CONTEXT_HEADER, PROTOCOL } from './prompt.ts'

export const name = 'self-context'
export const inject = ['tools', 'sessions', 'sessionProjections', 'systemPrompt']

export const GRAPH_TOOL = 'context_graph'
export const HISTORY_TOOL = 'context_history'

/** Plugin configuration. */
export interface Config {
  /** Register the protocol instructions as a system-prompt section. */
  instructions: boolean
  /** Prompt-section order of the instructions. */
  instructionsOrder: number
  /** Show the working graph as dynamic session context. */
  showGraph: boolean
  /** Order of the graph among dynamic session contexts. */
  graphContextOrder: number
  /** Maximum characters kept per node. */
  maxNodeContentChars: number
  /** Maximum live nodes. */
  maxNodes: number
  /** Maximum characters of one fold summary. */
  maxSummaryChars: number
}

export const Config: Schema<Config> = Schema.object({
  instructions: Schema.boolean().default(true).description('Add the Self-Context protocol to the system prompt.'),
  instructionsOrder: Schema.number().default(9000).description('System-prompt section order of the protocol.'),
  showGraph: Schema.boolean().default(true).description('Show the working graph to the model as session context.'),
  graphContextOrder: Schema.number().default(9000).description('Runtime-context order of the graph.'),
  maxNodeContentChars: Schema.natural().min(20).default(1000).description('Maximum characters per graph node.'),
  maxNodes: Schema.natural().min(1).default(200).description('Maximum live graph nodes.'),
  maxSummaryChars: Schema.natural().min(20).default(400).description('Maximum characters per fold summary.'),
})

function requireSession(exec: { agent?: { session: Session } }, tool: string): Session {
  if (exec.agent === undefined) throw new ToolArgsError([`${tool} can only be called by an agent with a session`])
  return exec.agent.session
}

/** The projection-registry surface shared by every supported dsh release. */
interface ProjectionRegistry {
  register(definition: unknown): unknown
  stateOf(session: Session, key: string): unknown
}

/**
 * What awaiting a registration yields: dsh 0.2.3+ resolve a handle reading one
 * unit's state at a Session cursor (0.3.0 holds the state in `ctx.sessionData`);
 * dsh 0.2.2 resolve the effect disposer, which carries no reader. The
 * registry-level `stateOf(session, key)` is deprecated from 0.2.3 on and warns
 * once per key, so a handle is preferred wherever it exists.
 */
interface AwaitedRegistration {
  stateOf(session: Session): unknown
}

/**
 * Register a host-only projection unit and return a reader for its state.
 * dsh 0.2.2 returns a disposer and 0.2.3+ an awaitable handle; the reader uses
 * the handle's `stateOf(session)` when present and the registry read otherwise.
 * @param ctx - plugin context.
 * @param definition - projection unit.
 * @returns a state reader that falls back to the empty state.
 */
async function registerUnit<S>(
  ctx: Context,
  definition: { key: string; init: () => S; apply: (state: S, event: never) => S; stateSchema: unknown; stateVersion: number },
): Promise<(session: Session) => S> {
  const registry = ctx.sessionProjections as unknown as ProjectionRegistry
  const registration = (await registry.register(definition)) as AwaitedRegistration | undefined
  if (registration !== undefined && typeof registration.stateOf === 'function') {
    return session => (registration.stateOf(session) as S | undefined) ?? definition.init()
  }
  return session => (registry.stateOf(session, definition.key) as S | undefined) ?? definition.init()
}

function formatK(chars: number): string {
  return chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`
}

/**
 * Render the steps still on the surface.
 * @param steps - step index.
 * @param onSurface - current surface sequences.
 * @returns one line per step.
 */
export function renderStepList(steps: StepsState, onSurface: ReadonlySet<number>): string {
  const lines: string[] = []
  let raw = 0
  for (const label of steps.order) {
    const info = steps.steps[label]
    if (info === undefined || !onSurface.has(info.assistantSeq)) continue
    if (info.folded !== undefined) {
      lines.push(`${label}  [folded] ${info.folded}`)
      continue
    }
    raw += info.chars
    const calls = info.calls.length === 0 ? '(reply only)' : info.calls.join('; ')
    lines.push(`${label}  ${formatK(info.chars)}  ${calls}${info.pending.length > 0 ? '  [running]' : ''}`)
  }
  if (lines.length === 0) return 'No steps are in context yet.'
  return `Steps in context (turn.step), ${formatK(raw)} unfolded:\n${lines.join('\n')}`
}

/**
 * Mount the working graph, history tools, projections and prompt contributions.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  for (const projection of selfContextProjections) ctx.sessions.registerMessageProjection(projection)

  const graphOf = await registerUnit<GraphState>(ctx, {
    key: 'selfContext.graph',
    stateSchema: graphStateSchema,
    init: emptyGraph,
    apply: applyGraphEvent,
    stateVersion: 1,
  })
  const stepsOf = await registerUnit<StepsState>(ctx, {
    key: 'selfContext.steps',
    stateSchema: stepsStateSchema,
    init: emptySteps,
    apply: applyStepEvent,
    stateVersion: 1,
  })

  // The Context pane (client.js) reads this one.
  await (ctx.sessionProjections as unknown as ProjectionRegistry).register(viewProjection)

  if (config.instructions) {
    ctx.systemPrompt.section({ name: 'self-context:protocol', order: config.instructionsOrder, text: PROTOCOL, interpolate: false })
  }
  if (config.showGraph) {
    ctx.systemPrompt.context({
      name: 'self-context:graph',
      order: config.graphContextOrder,
      required: true,
      interpolate: false,
      // The agent being assembled for carries its session (absent on diagnostics).
      text: ({ agent }) => {
        const session = agent?.session
        if (session === undefined) return ''
        const graph = serializeGraph(graphOf(session))
        return graph === '' ? '' : `${GRAPH_CONTEXT_HEADER}\n${graph}`
      },
    })
  }

  ctx.tools.register(defineTool({
    name: GRAPH_TOOL,
    description:
      'Edit your working graph: the durable record of goals, findings, hypotheses, plans, dead ends and your current answer. '
      + 'It stays visible after old steps are folded or compacted. Send only the changes.',
    parameters: {
      ops: {
        required: true,
        description: 'Changes to apply in order.',
        // Some models send the array as a JSON string; readGraphOps accepts both.
        oneOf: [
          {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                op: { type: 'string', enum: [...GRAPH_OPS], description: 'add | edit | link | remove. Omitted: edit when the id exists, otherwise add.' },
                id: { type: 'string', description: 'Node id, e.g. "f3". Optional on add (generated); required otherwise.' },
                type: { type: 'string', description: 'goal, subgoal, finding, hypothesis, plan, lead, deadend, answer, …' },
                content: { type: 'string', description: 'One line: what was established and where (file:line, command, URL).' },
                status: { type: 'string', description: 'e.g. pending, active, done, failed.' },
                parents: { type: 'array', items: { type: 'string' }, description: 'Ids this node rests on (add, link).' },
              },
            },
          },
          { type: 'string', description: 'The same array as JSON text.' },
        ],
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          applied: { type: 'integer', required: true },
          nodes: { type: 'integer', required: true },
          errors: { type: 'array', required: true, items: { type: 'string' } },
          graph: { type: 'string', required: true },
        },
      },
      // Runtime context is refreshed only when a user message is admitted, so within
      // a long turn this result is how the model sees the current graph and its ids.
      render: (_args, value) => [{
        type: 'text',
        text: `Graph updated: ${value.applied} change(s) applied, ${value.nodes} live node(s).`
          + (value.errors.length > 0 ? `\nProblems:\n- ${value.errors.join('\n- ')}` : '')
          + (value.graph === '' ? '' : `\nCurrent graph:\n${value.graph}`),
      }],
    },
    execute(args, exec) {
      const session = requireSession(exec, GRAPH_TOOL)
      const draft = cloneGraph(graphOf(session))
      const { ops, problems } = readGraphOps(args.ops, id => getNode(draft, id)?.removed === false)
      if (problems.length > 0) throw new ToolArgsError(problems)
      if (ops.length === 0) throw new ToolArgsError(['ops must contain at least one operation'])
      const { applied, errors } = applyGraphOps(draft, ops, config)
      if (applied.length > 0) appendPluginRecord(session, GRAPH_EVENT, { ops: applied })
      const nodes = Object.values(draft.nodes).filter(node => !node.removed).length
      return Promise.resolve({ applied: applied.length, nodes, errors, graph: serializeGraph(draft) })
    },
    presentCall: args => ({ card: 'generic', title: 'Update working graph', kind: 'other', rawInput: readGraphOps(args.ops).ops }),
  }))

  ctx.tools.register(defineTool({
    name: HISTORY_TOOL,
    description:
      'Manage your own conversation history. "list" shows steps (turn.step) in context; "fold" replaces finished steps '
      + 'with your one-line summary to free context; "unfold" restores folded steps exactly.',
    parameters: {
      op: { type: 'string', required: true, enum: ['list', 'fold', 'unfold'] },
      steps: { type: 'array', items: { type: 'string' }, description: 'Step labels as op "list" shows them, like "1.2" (fold, unfold).' },
      summary: { type: 'string', description: 'fold only: one line saying what the folded steps showed.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute(args, exec) {
      const session = requireSession(exec, HISTORY_TOOL)
      const index = stepsOf(session)
      const onSurface = new Set<number>(session.surface.nodes)
      if (args.op === 'list') return Promise.resolve(renderStepList(index, onSurface))

      const labels = args.steps ?? []
      if (labels.length === 0) throw new ToolArgsError([`${args.op} needs steps, e.g. ["1.2"]`])
      const refs: StepRef[] = []
      const problems: string[] = []
      let unknown = false
      for (const label of labels) {
        const ref = parseStepLabel(label)
        const info: StepInfo | undefined = ref === undefined ? undefined : index.steps[stepLabel(ref)]
        if (ref === undefined) problems.push(`"${label}" is not a turn.step label`)
        else if (info === undefined || !onSurface.has(info.assistantSeq)) {
          unknown = true
          problems.push(`step ${label} is not in context`)
        }
        else if (refs.some(seen => stepLabel(seen) === stepLabel(ref))) problems.push(`step ${label} is listed twice`)
        else if (args.op === 'fold' && info.folded !== undefined) problems.push(`step ${label} is already folded`)
        else if (args.op === 'fold' && info.pending.length > 0) problems.push(`step ${label} is still running`)
        else if (args.op === 'unfold' && info.folded === undefined) problems.push(`step ${label} is not folded`)
        else refs.push(ref)
      }
      // A guessed label: show the real ones, so the next call can be right without a separate list.
      if (unknown) problems.push(`nothing was changed. ${renderStepList(index, onSurface)}`)
      if (problems.length > 0) throw new ToolArgsError(problems)

      if (args.op === 'unfold') {
        appendPluginRecord(session, UNFOLD_EVENT, { steps: refs })
        return Promise.resolve(`Unfolded ${refs.map(stepLabel).join(', ')}; the original steps are back in context.`)
      }
      const summary = (args.summary ?? '').replace(/\s+/g, ' ').trim()
      if (summary.length === 0) throw new ToolArgsError(['fold needs a one-line summary of what the steps showed'])
      const bounded = summary.length <= config.maxSummaryChars ? summary : `${summary.slice(0, config.maxSummaryChars - 1)}…`
      const freed = refs.reduce((total, ref) => total + (index.steps[stepLabel(ref)]?.chars ?? 0), 0)
      appendPluginRecord(session, FOLD_EVENT, { steps: refs, summary: bounded })
      return Promise.resolve(`Folded ${refs.map(stepLabel).join(', ')} (about ${formatK(freed)} hidden). Unfold restores them.`)
    },
    presentCall: args => ({
      card: 'generic',
      title: args.op === 'list' ? 'List context steps' : `${args.op === 'fold' ? 'Fold' : 'Unfold'} ${(args.steps ?? []).join(', ')}`,
      kind: 'other',
    }),
  }))
}
