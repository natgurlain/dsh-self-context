import { describe, expect, it } from 'vitest'
import { applyGraphOps, emptyGraph, getNode, replayGraph, serializeGraph } from '../src/graph.ts'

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
})
