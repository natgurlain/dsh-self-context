/**
 * The working graph G_t from Self-Context (arXiv:2612.01681), ported to a pure,
 * replayable TypeScript model. Nodes have stable ids and append-only revisions;
 * `remove` tombstones a node so it leaves the model-facing view but stays in
 * history. The same `applyGraphOps` both validates a model call and replays the
 * durable `self-context/graph` events, so live state and replay never diverge.
 */

/** Graph operation kinds the model may issue. */
export const GRAPH_OPS = ['add', 'edit', 'link', 'remove'] as const
export type GraphOpKind = (typeof GRAPH_OPS)[number]

/** One model-issued graph operation, before normalization. */
export interface GraphOpInput {
  op: GraphOpKind
  id?: string
  type?: string
  content?: string
  status?: string
  parents?: string[]
}

/**
 * Read the `ops` a model sent, repairing the two shapes seen from real models:
 * the array sent as a JSON string, and an operation without `op` (an edit
 * when `exists` says its id is a live node, otherwise an add). Returns the
 * operations and the problems that make the call unusable.
 */
export function readGraphOps(raw: unknown, exists: (id: string) => boolean = () => false): { ops: GraphOpInput[]; problems: string[] } {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return { ops: [], problems: ['ops must be an array of operations (a JSON string of one was not valid JSON)'] }
    }
  }
  if (!Array.isArray(value)) return { ops: [], problems: ['ops must be an array of operations'] }
  const ops: GraphOpInput[] = []
  const problems: string[] = []
  const text = (field: unknown): string | undefined => typeof field === 'string' ? field : typeof field === 'number' ? String(field) : undefined
  value.forEach((item: unknown, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problems.push(`ops[${index}] must be an object`)
      return
    }
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const op = entry.op !== undefined ? entry.op : id !== '' && exists(id) ? 'edit' : 'add'
    if (typeof op !== 'string' || !(GRAPH_OPS as readonly string[]).includes(op)) {
      problems.push(`ops[${index}].op must be one of ${GRAPH_OPS.join(', ')}`)
      return
    }
    const parents = Array.isArray(entry.parents) ? entry.parents.map(text).filter((parent): parent is string => parent !== undefined) : undefined
    const out: GraphOpInput = { op: op as GraphOpKind }
    for (const key of ['id', 'type', 'content', 'status'] as const) {
      const field = text(entry[key])
      if (field !== undefined) out[key] = field
    }
    if (parents !== undefined) out.parents = parents
    ops.push(out)
  })
  return { ops, problems }
}

/** One normalized operation as persisted in the session log. */
export interface GraphOp {
  op: GraphOpKind | 'restore'
  id: string
  type?: string
  content?: string
  status?: string
  parents?: string[]
}

/** One node of the working graph. */
export interface GraphNode {
  id: string
  type: string
  content: string
  status?: string | undefined
  parents: string[]
  /** Monotonic revision number; 1 on creation. */
  v: number
  /** Tombstoned nodes are hidden from the model but kept in history. */
  removed: boolean
}

/** The whole working graph as plain JSON: nodes by id plus creation order. */
export interface GraphState {
  nodes: Record<string, GraphNode>
  order: string[]
}

/** Result of applying one batch of model operations. */
export interface GraphApplyResult {
  /** Normalized operations that took effect, in order; persist these. */
  applied: GraphOp[]
  /** Recoverable problems reported back to the model. */
  errors: string[]
}

/** Limits applied while normalizing model input. */
export interface GraphLimits {
  maxNodeContentChars: number
  maxNodes: number
}

const ID_PATTERN = /^[A-Za-z][\w.-]{0,39}$/
const ID_PREFIX: Record<string, string> = { goal: 'g', subgoal: 's', finding: 'f', hypothesis: 'h', plan: 'p', answer: 'a', lead: 'l', deadend: 'd' }

/** Own-property node lookup, safe against ids like `constructor`. */
export function getNode(state: GraphState, id: string): GraphNode | undefined {
  return Object.hasOwn(state.nodes, id) ? state.nodes[id] : undefined
}

function setNode(state: GraphState, id: string, node: GraphNode): void {
  state.nodes[id] = node
}

/** A deep copy that later operations may mutate. */
export function cloneGraph(state: GraphState): GraphState {
  return { nodes: { ...state.nodes }, order: [...state.order] }
}

/** An empty working graph. */
export function emptyGraph(): GraphState {
  return { nodes: {}, order: [] }
}

function clean(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function cleanAttr(value: string | undefined): string | undefined {
  return clean(value?.replace(/\s+/g, ' '), 60)
}

function freshId(state: GraphState, type: string): string {
  const prefix = ID_PREFIX[type] ?? 'n'
  let i = 1
  while (Object.hasOwn(state.nodes, `${prefix}${i}`)) i += 1
  return `${prefix}${i}`
}

function liveCount(state: GraphState): number {
  let count = 0
  for (const node of Object.values(state.nodes)) if (!node.removed) count += 1
  return count
}

/**
 * Apply model operations, mutating `state`. Invalid operations are skipped and
 * reported; valid ones are normalized (fresh ids assigned, unknown parents
 * dropped) so replaying `applied` reproduces exactly the same state.
 * @param state - graph to mutate.
 * @param ops - operations in model order.
 * @param limits - content and size limits.
 * @returns normalized applied operations and recoverable errors.
 */
export function applyGraphOps(state: GraphState, ops: readonly GraphOpInput[], limits: GraphLimits): GraphApplyResult {
  const applied: GraphOp[] = []
  const errors: string[] = []
  const filterParents = (id: string, parents: readonly string[] | undefined): string[] => {
    const out: string[] = []
    for (const raw of parents ?? []) {
      const parent = raw.trim()
      if (parent.length === 0 || parent === id || out.includes(parent)) continue
      if (!Object.hasOwn(state.nodes, parent)) {
        errors.push(`${id}: parent "${parent}" does not exist; dropped`)
        continue
      }
      out.push(parent)
    }
    return out
  }
  for (const input of ops) {
    const id = input.id?.trim() ?? ''
    if (id.length > 0 && !ID_PATTERN.test(id)) {
      errors.push(`${input.op} "${id}": ids are 1-40 chars of letters, digits, '_', '.', '-' and start with a letter`)
      continue
    }
    const content = clean(input.content, limits.maxNodeContentChars)
    const status = cleanAttr(input.status)
    const type = cleanAttr(input.type)
    switch (input.op) {
      case 'add': {
        const existing = id.length > 0 ? getNode(state, id) : undefined
        if (existing !== undefined) {
          // Self-Context treats add-on-existing-id as a revision that keeps references.
          if (content === undefined && status === undefined) {
            errors.push(`add "${id}": id already exists and there is nothing to revise`)
            continue
          }
          if (existing.removed) {
            applied.push(applyOne(state, { op: 'restore', id }))
            errors.push(`add "${id}": id was removed earlier; restored and revised`)
          } else {
            errors.push(`add "${id}": id already exists; applied as an edit`)
          }
          applied.push(applyOne(state, { op: 'edit', id, ...content === undefined ? {} : { content }, ...status === undefined ? {} : { status } }))
          continue
        }
        if (content === undefined) {
          errors.push(`add "${id || '?'}": content is required`)
          continue
        }
        if (liveCount(state) >= limits.maxNodes) {
          errors.push(`add "${id || '?'}": the graph already holds ${limits.maxNodes} nodes; remove or merge some first`)
          continue
        }
        const nodeType = type ?? 'note'
        const nodeId = id.length > 0 ? id : freshId(state, nodeType)
        const parents = filterParents(nodeId, input.parents)
        applied.push(applyOne(state, {
          op: 'add', id: nodeId, type: nodeType, content,
          ...status === undefined ? {} : { status },
          ...parents.length > 0 ? { parents } : {},
        }))
        continue
      }
      case 'edit': {
        const node = getNode(state, id)
        if (node === undefined) {
          errors.push(`edit "${id}": no such node`)
          continue
        }
        if (content === undefined && status === undefined && type === undefined) {
          errors.push(`edit "${id}": nothing to change`)
          continue
        }
        if (node.removed) applied.push(applyOne(state, { op: 'restore', id }))
        applied.push(applyOne(state, {
          op: 'edit', id,
          ...content === undefined ? {} : { content },
          ...status === undefined ? {} : { status },
          ...type === undefined ? {} : { type },
        }))
        continue
      }
      case 'link': {
        if (getNode(state, id) === undefined) {
          errors.push(`link "${id}": no such node`)
          continue
        }
        const parents = filterParents(id, input.parents)
        if (parents.length === 0) {
          errors.push(`link "${id}": no valid parents given`)
          continue
        }
        applied.push(applyOne(state, { op: 'link', id, parents }))
        continue
      }
      case 'remove': {
        const node = getNode(state, id)
        if (node === undefined || node.removed) {
          errors.push(`remove "${id}": no such live node`)
          continue
        }
        applied.push(applyOne(state, { op: 'remove', id }))
        continue
      }
      default:
        errors.push(`unknown op "${String((input as { op: unknown }).op)}"`)
    }
  }
  return { applied, errors }
}

/**
 * Apply one already-normalized operation. Used for live application and replay.
 * @param state - graph to mutate.
 * @param op - normalized operation.
 * @returns the same operation, for chaining into an applied list.
 */
export function applyOne(state: GraphState, op: GraphOp): GraphOp {
  const node = getNode(state, op.id)
  switch (op.op) {
    case 'add':
      setNode(state, op.id, {
        id: op.id, type: op.type ?? 'note', content: op.content ?? '',
        ...op.status === undefined ? {} : { status: op.status },
        parents: [...op.parents ?? []], v: 1, removed: false,
      })
      state.order.push(op.id)
      break
    case 'edit':
      if (node === undefined) break
      setNode(state, op.id, {
        ...node,
        ...op.content === undefined ? {} : { content: op.content },
        ...op.status === undefined ? {} : { status: op.status },
        ...op.type === undefined ? {} : { type: op.type },
        v: node.v + 1,
      })
      break
    case 'link':
      if (node === undefined) break
      setNode(state, op.id, { ...node, parents: [...new Set([...node.parents, ...op.parents ?? []])], v: node.v + 1 })
      break
    case 'remove':
      if (node === undefined) break
      setNode(state, op.id, { ...node, removed: true, v: node.v + 1 })
      break
    case 'restore':
      if (node === undefined) break
      setNode(state, op.id, { ...node, removed: false, v: node.v + 1 })
      break
  }
  return op
}

/**
 * Rebuild a graph from persisted operation batches.
 * @param batches - `ops` arrays of `self-context/graph` events in log order.
 * @returns the reconstructed graph.
 */
export function replayGraph(batches: Iterable<readonly GraphOp[]>): GraphState {
  const state = emptyGraph()
  for (const ops of batches) for (const op of ops) applyOne(state, op)
  return state
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/\n/g, ' ')
}

function body(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
}

/**
 * Serialize live nodes in creation order, in the same `<node>` vocabulary the
 * model writes with. Tombstoned nodes are omitted.
 * @param state - graph to render.
 * @returns XML-ish text, or an empty string for an empty graph.
 */
export function serializeGraph(state: GraphState): string {
  const lines: string[] = []
  for (const id of state.order) {
    const node = getNode(state, id)
    if (node === undefined || node.removed) continue
    const parts = [`id="${attr(node.id)}"`, `type="${attr(node.type)}"`]
    if (node.parents.length > 0) parts.push(`parents="${attr(node.parents.join(','))}"`)
    if (node.status !== undefined) parts.push(`status="${attr(node.status)}"`)
    if (node.v > 1) parts.push(`v="${node.v}"`)
    lines.push(`  <node ${parts.join(' ')}>${body(node.content)}</node>`)
  }
  return lines.length === 0 ? '' : `<graph>\n${lines.join('\n')}\n</graph>`
}
