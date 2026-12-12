import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { applyViewEvent, emptyView, viewProjection, type ViewState } from '../src/view.ts'

let seq = 0
const event = (type: string, data: unknown): SessionEvent => ({ type, seq: seq++, time: 1000 + seq, data }) as unknown as SessionEvent
const step = (turn: number, n: number, text = 'x'.repeat(100)): SessionEvent[] => [
  event('assistant/message', { turn, step: n, message: { content: [{ type: 'tool-call', id: `c${turn}.${n}`, name: 'read', arguments: '{"a":1}' }] } }),
  event('tool/result', { turn, step: n, message: { toolCallId: `c${turn}.${n}`, content: [{ type: 'text', text }] } }),
]
const graph = (...ops: unknown[]): SessionEvent => event('plugin:dsh-self-context/graph', { ops })
const run = (events: SessionEvent[], from: ViewState = emptyView()): ViewState => events.reduce(applyViewEvent, from)

describe('the Context pane\'s view', () => {
  it('holds the live notes with when each changed, and the newest changes first', () => {
    const { view } = run([
      ...step(1, 1),
      graph({ op: 'add', id: 'g', type: 'goal', content: 'Ship it' }, { op: 'add', id: 'old', type: 'lead', content: 'Maybe' }),
      ...step(1, 2), ...step(1, 3),
      graph({ op: 'add', id: 'f', type: 'finding', content: 'It works', parents: ['g'], status: 'done' }, { op: 'remove', id: 'old' }),
      ...step(1, 4),
      event('compaction/summary', {}),
    ])
    expect(view).toMatchObject({ steps: 4, notesStep: 3, compactions: 1 })
    expect(view.notes.map(note => [note.id, note.step])).toEqual([['g', 1], ['f', 3]])
    expect(view.changes.map(change => `${change.kind} ${change.subject}`)).toEqual(['remove old', 'add f', 'add old', 'add g'])
    expect(viewProjection.wire.viewSchema.parse(view)).toEqual(view)
  })

  it('follows folds, and unfolding some of the steps folded together', () => {
    const steps = [...step(1, 1), ...step(1, 2), ...step(1, 3)]
    const ref = (n: number) => ({ turn: 1, step: n })
    const folded = run([...steps, event('plugin:dsh-self-context/fold', { steps: [ref(1), ref(2)], summary: 'Read both' })])
    expect(folded.view.folds).toEqual([{ steps: ['1.1', '1.2'], summary: 'Read both', chars: 222, calls: ['read {"a":1}', 'read {"a":1}'] }])
    const partly = run([event('plugin:dsh-self-context/unfold', { steps: [ref(1)] })], folded)
    expect(partly.view.folds).toEqual([{ steps: ['1.2'], summary: 'Read both', chars: 111, calls: ['read {"a":1}'] }])
    expect(run([event('plugin:dsh-self-context/unfold', { steps: [ref(2)] })], partly).view.folds).toEqual([])
  })

  it('sends nothing for events the pane does not show', () => {
    const [assistant, result] = step(1, 1)
    const before = run([assistant!])
    const after = run([result!], before)
    expect(after.view).toBe(before.view)
    expect(run([event('turn/end', {})], after)).toBe(after)
    // A saved state carries on where it stopped.
    expect(run(step(1, 2), viewProjection.stateSchema.parse(JSON.parse(JSON.stringify(after)))).view.steps).toBe(2)
  })
})

describe('the pane\'s script', () => {
  it('nests each note under the first live note it rests on, once, even in a cycle', () => {
    let loaded: { id: string; exports: { nest: (notes: unknown[]) => Array<{ note: { id: string }; depth: number; others: string[] }> } } | undefined
    const window = { __ModuleLoader__: { load: (m: { id: string; factory: (r: () => unknown) => never }) => { loaded = { id: m.id, exports: m.factory(() => ({})) } } } }
    new Function('window', 'localStorage', readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'))(window, { getItem: () => null })
    const note = (id: string, ...parents: string[]) => ({ id, parents })
    const rows = loaded!.exports.nest([note('a'), note('b', 'gone', 'a'), note('c', 'b', 'a'), note('x', 'y'), note('y', 'x'), note('z', 'x')])
    expect(rows.map(row => [row.note.id, row.depth, row.others])).toEqual([['a', 0, []], ['b', 1, []], ['c', 2, ['a']], ['x', 0, ['y']], ['y', 0, ['x']], ['z', 0, ['x']]])
    expect(loaded!.id).toBe('@natgurlain/dsh-self-context')
  })
})
