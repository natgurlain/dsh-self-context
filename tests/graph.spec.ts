import { describe, expect, it } from 'vitest'
import { applyGraphOps, emptyGraph, getNode, readGraphOps, replayGraph, serializeGraph } from '../src/graph.ts'

const limits = { maxNodeContentChars: 200, maxNodes: 5 }

describe('working graph', () => {
  it('adds, edits, links and removes nodes, generating ids by type', () => {
    const graph = emptyGraph()
    const first = applyGraphOps(graph, [
      { op: 'add', id: 'g', type: 'goal', content: 'Find the timeout' },
      { op: 'add', type: 'finding', content: 'timeout read from CONFIG', parents: ['g'] },
      { op: 'add', type: 'hypothesis', content: 'retry wrapper ignores it', parents: ['f1', 'missing'] },
    ], limits)
    expect(first.errors).toEqual(['h1: parent "missing" does not exist; dropped'])
    expect(getNode(graph, 'f1')?.parents).toEqual(['g'])
    expect(getNode(graph, 'h1')?.parents).toEqual(['f1'])

    const second = applyGraphOps(graph, [
      { op: 'edit', id: 'f1', status: 'done' },
      { op: 'link', id: 'h1', parents: ['g'] },
      { op: 'remove', id: 'h1' },
      { op: 'edit', id: 'nope', content: 'x' },
    ], limits)
    expect(second.errors).toEqual(['edit "nope": no such node'])
    expect(serializeGraph(graph)).toBe([
      '<graph>',
      '  <node id="g" type="goal">Find the timeout</node>',
      '  <node id="f1" type="finding" parents="g" status="done" v="2">timeout read from CONFIG</node>',
      '</graph>',
    ].join('\n'))
  })

  it('treats add on an existing id as an edit and restores removed nodes', () => {
    const graph = emptyGraph()
    applyGraphOps(graph, [{ op: 'add', id: 'a', type: 'answer', content: 'v1' }, { op: 'remove', id: 'a' }], limits)
    const result = applyGraphOps(graph, [{ op: 'add', id: 'a', content: 'v2' }], limits)
    expect(result.errors[0]).toContain('restored')
    expect(getNode(graph, 'a')).toMatchObject({ content: 'v2', removed: false })
  })

  it('replays normalized operations to the same state', () => {
    const live = emptyGraph()
    const batches = [
      applyGraphOps(live, [{ op: 'add', type: 'goal', content: 'G' }, { op: 'add', type: 'plan', content: 'P', parents: ['g1'] }], limits).applied,
      applyGraphOps(live, [{ op: 'add', id: 'g1', content: 'G2' }, { op: 'remove', id: 'p1' }], limits).applied,
    ]
    expect(replayGraph(batches)).toEqual(live)
  })

  it('enforces limits and rejects malformed ids', () => {
    const graph = emptyGraph()
    const result = applyGraphOps(graph, [
      { op: 'add', id: '9bad', content: 'x' },
      { op: 'add', id: '__proto__', content: 'x' },
      { op: 'add', content: 'y'.repeat(500) },
      ...Array.from({ length: 6 }, (_, i) => ({ op: 'add' as const, content: `n${i}` })),
    ], limits)
    expect(result.errors.filter(e => e.includes('ids are'))).toHaveLength(2)
    expect(result.errors.at(-1)).toContain('already holds 5 nodes')
    expect(getNode(graph, 'n1')?.content).toHaveLength(200)
    expect(Object.getPrototypeOf(graph.nodes)).toBe(Object.prototype)
  })

  it('escapes markup in serialized content', () => {
    const graph = emptyGraph()
    applyGraphOps(graph, [{ op: 'add', id: 'f', type: 'finding', content: 'a < b & "c"', status: 'x"y' }], limits)
    expect(serializeGraph(graph)).toContain('<node id="f" type="finding" status="x&quot;y">a &lt; b &amp; "c"</node>')
  })

  describe('readGraphOps (shapes real models send)', () => {
    it('reads an operation without op as an edit of a live id, otherwise an add', () => {
      const graph = emptyGraph()
      applyGraphOps(graph, [{ op: 'add', id: 'h1', type: 'hypothesis', content: 'pool leak?' }], limits)
      // qwen4-35b-a3b, live session: every field but op.
      const { ops, problems } = readGraphOps([
        { content: 'CONFIRMED: ReportJob.run leaks connections', id: 'h1', status: 'done', type: 'finding' },
        { content: 'Fix applied: try/finally', id: 'p1', status: 'done', type: 'plan' },
      ], id => getNode(graph, id)?.removed === false)
      expect(problems).toEqual([])
      expect(ops.map(op => op.op)).toEqual(['edit', 'add'])
      const result = applyGraphOps(graph, ops, limits)
      expect(getNode(graph, 'h1')).toMatchObject({ content: 'CONFIRMED: ReportJob.run leaks connections', status: 'done' })
      expect(getNode(graph, 'p1')?.type).toBe('plan')
      expect(result.errors).toEqual([])
    })

    it('reads ops sent as a JSON string', () => {
      const { ops, problems } = readGraphOps('[{"op": "add", "type": "goal", "content": "Investigate timeouts", "status": "active"}]')
      expect(problems).toEqual([])
      expect(ops).toEqual([{ op: 'add', type: 'goal', content: 'Investigate timeouts', status: 'active' }])
    })

    it('rejects what it cannot read', () => {
      expect(readGraphOps('[{"op": "add"').problems[0]).toContain('not valid JSON')
      expect(readGraphOps({ op: 'add' }).problems).toEqual(['ops must be an array of operations'])
      expect(readGraphOps([1, { op: 'delete', id: 'x' }]).problems).toEqual(['ops[0] must be an object', 'ops[1].op must be one of add, edit, link, remove'])
    })

    it('drops fields of the wrong type instead of storing them', () => {
      const { ops } = readGraphOps([{ op: 'link', id: 'a', parents: ['b', 3, null], content: { x: 1 } }])
      expect(ops).toEqual([{ op: 'link', id: 'a', parents: ['b', '3'] }])
    })
  })
})
