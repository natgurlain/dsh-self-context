/**
 * Full agent-loop integration: a scripted model drives the real plugin through
 * the production dsh AgentLoop. Only the model is mocked; tools, session log,
 * projections, prompt assembly and request derivation are shipping code.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { checkSessionLog, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { foldSurface, Session } from '@deepseek-ai/dsh-session-store'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlStore from '@deepseek-ai/dsh-session-persistence-jsonl'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'
import * as SelfContext from '../src/index.ts'

const BIG = `LOG-LINE ${'x'.repeat(4000)} SECRET-MARKER`

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** DSH's JSONL session store over `root`, as the app mounts it. */
async function openStore(root: string): Promise<any> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlStore as never, { root, compression: 'zstd' } as never)
  return (ctx as unknown as { sessionPersistence: unknown }).sessionPersistence
}

/** A session over logged events, as DSH builds one when it reopens a log. */
function rebuild(id: string, events: readonly SessionEvent[]): Session {
  const log = checkSessionLog(brandString<SessionId>(id), undefined, events, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log), { mode: 'create', projections: [...SelfContext.selfContextProjections] })
}

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SelfContext, {} as SelfContext.Config)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.tools.register(defineTool({
    name: 'read_log',
    description: 'Return a large log.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => Promise.resolve(BIG),
  }))
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function idle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function say(ctx: Context, agent: Agent, text: string): Promise<void> {
  const done = idle(ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await done
}

function text(value: unknown): string {
  return JSON.stringify(value)
}

function toolResults(agent: Agent, name: string): string[] {
  const events = agent.session.snapshotEvents()
  const ids = new Set(events.flatMap(e => e.type === 'tool/call' && e.data.name === name ? [e.data.callId] : []))
  return events.flatMap(e => e.type === 'tool/result' && ids.has(e.data.message.toolCallId)
    ? [e.data.message.content.map(b => b.type === 'text' ? b.text : '').join('')]
    : [])
}

describe('dsh-self-context through the agent loop', () => {
  it('keeps a working graph, folds a finished step losslessly and unfolds it', async () => {
    const seen: GenerateOptions[] = []
    const capture = (chunks: ReturnType<typeof textResponse>) => (options: GenerateOptions) => {
      seen.push(options)
      return chunks
    }
    const adapter = new MockAdapter([
      // turn 1
      capture(toolCallResponse('c1', 'context_graph', { ops: [{ op: 'add', id: 'g', type: 'goal', content: 'Find why requests time out' }] })),
      capture(toolCallResponse('c2', 'read_log', { path: '/var/log/app.log' })),
      capture(toolCallResponse('c3', 'context_graph', { ops: [{ op: 'add', type: 'finding', parents: ['g'], content: 'app.log: pool exhausted at 30s' }] })),
      capture(toolCallResponse('c4', 'context_history', { op: 'list' })),
      capture(toolCallResponse('c5', 'context_history', { op: 'fold', steps: ['1.2', '1.9'], summary: 'x' })),
      capture(toolCallResponse('c6', 'context_history', { op: 'fold', steps: ['1.2'], summary: 'read app.log: pool exhausted -> f1' })),
      capture(textResponse('Pool exhaustion causes the timeouts.')),
      // turn 2
      capture(toolCallResponse('c7', 'context_history', { op: 'unfold', steps: ['1.2'] })),
      capture(textResponse('Raw log restored.')),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-it'), { provider: 'mock', model: 'mock' })

    await say(ctx, agent, 'Why do requests time out?')

    // The protocol is in the system prompt. Within a turn, each context_graph result
    // carries the current graph with its ids (runtime context refreshes per turn).
    expect(text(seen[0]!.messages)).toContain('Context self-management')
    const graphResults = toolResults(agent, 'context_graph')
    expect(graphResults[0]).toContain('<node id="g" type="goal">Find why requests time out</node>')
    expect(graphResults[1]).toContain('<node id="f1" type="finding" parents="g">app.log: pool exhausted at 30s</node>')
    expect(text(seen[3]!.messages)).toContain('<node id=\\"f1\\"')

    // list reports step labels and sizes; the invalid fold is rejected without side effects.
    const [list] = toolResults(agent, 'context_history')
    expect(list).toMatch(/^1\.2 {2}4\.\dk chars {2}read_log/m)
    const refused = toolResults(agent, 'context_history')[1]!
    expect(refused).toContain('step 1.9 is not in context')
    // The refusal carries the real labels, so the model can correct the call at once.
    expect(refused).toMatch(/^1\.2 {2}4\.\dk chars {2}read_log/m)

    // After the fold the big output is gone from the request but kept in the log.
    const afterFold = text(seen[6]!.messages)
    expect(text(seen[5]!.messages)).toContain('SECRET-MARKER')
    expect(afterFold).not.toContain('SECRET-MARKER')
    expect(afterFold).toContain('[Folded step 1.2] read app.log: pool exhausted -> f1')
    expect(afterFold).toContain('[Result folded into step 1.2.]')
    expect(text(agent.session.snapshotEvents())).toContain('SECRET-MARKER')
    // The graph still holds the finding.
    expect(afterFold).toContain('pool exhausted at 30s')

    await say(ctx, agent, 'Show me the raw log again.')
    // The next turn re-admits runtime context with the graph.
    expect(text(seen[7]!.messages)).toContain(SelfContext.GRAPH_CONTEXT_HEADER)
    expect(text(seen[8]!.messages)).toContain('SECRET-MARKER')
    expect(text(seen[8]!.messages)).not.toContain('[Folded step 1.2]')
  })

  it('reconstructs folds on resume and in detached replay', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'read_log', { path: 'a' }),
      toolCallResponse('c2', 'context_history', { op: 'fold', steps: ['1.1'], summary: 'read a: nothing useful' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-replay'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'go')

    const events = agent.session.snapshotEvents()
    const live = agent.session.deriveMessages()
    expect(text(live)).not.toContain('SECRET-MARKER')

    const resumed = rebuild('resumed', events)
    expect(resumed.deriveMessages()).toEqual(live)
    const fold = foldSurface(events, [...SelfContext.selfContextProjections])
    expect(text([...fold.projectedMessages.values()])).toContain('[Folded step 1.1] read a: nothing useful')
    // Without the plugin a reader sees the raw history, so disabling it never loses data.
    expect(text([...foldSurface(events, []).projectedMessages.values()])).not.toContain('[Folded step')
  })

  it('rejects folding the running step and needs an agent session', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'context_history', { op: 'fold', steps: ['1.1'], summary: 'self' }),
      textResponse('ok'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-self'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'go')
    expect(toolResults(agent, 'context_history')[0]).toContain('step 1.1 is still running')
    expect(agent.session.snapshotEvents().some(e => e.type === SelfContext.FOLD_EVENT || e.type === 'self-context/fold')).toBe(false)
  })

  it('accepts the graph calls real models get wrong: no op, and ops as a JSON string', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'context_graph', { ops: JSON.stringify([{ op: 'add', id: 'g', type: 'goal', content: 'Find the leak' }]) }),
      toolCallResponse('c2', 'context_graph', { ops: [{ id: 'g', status: 'done', content: 'Leak found in ReportJob.run' }, { id: 'a', type: 'answer', content: 'try/finally' }] }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-lenient'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'go')
    const results = toolResults(agent, 'context_graph')
    expect(results[0]).toContain('1 change(s) applied')
    expect(results[1]).toContain('<node id="g" type="goal" status="done" v="2">Leak found in ReportJob.run</node>')
    expect(results[1]).toContain('<node id="a" type="answer">try/finally</node>')
    expect(results.join('\n')).not.toMatch(/invalid arguments|Problems:/)
  })

  it('writes only events DSH can read back from disk, and a reloaded session keeps graph and folds', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'read_log', { path: 'a' }),
      toolCallResponse('c2', 'context_graph', { ops: [{ op: 'add', id: 'f', type: 'finding', content: 'a: pool exhausted' }] }),
      toolCallResponse('c3', 'context_history', { op: 'fold', steps: ['1.1'], summary: 'read a: pool exhausted -> f' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-disk'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'go')
    // What DSH does when it opens a session that is not in memory (after a restart, or a cold read).
    const stored = JSON.parse(JSON.stringify(agent.session.snapshotEvents())) as ReturnType<typeof agent.session.snapshotEvents>
    expect(() => validateStoredEvents({ id: 'sc-disk' } as never, stored as never)).not.toThrow()
    const live = agent.session.deriveMessages()
    const reloaded = rebuild('sc-disk-2', stored)
    expect(reloaded.deriveMessages()).toEqual(live)
    expect(text(live)).toContain('[Folded step 1.1] read a: pool exhausted -> f')
  })

  it('repairs a session logged by 0.1.x so DSH lists and reopens it, with the same graph and folds', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'read_log', { path: 'a' }),
      toolCallResponse('c2', 'context_graph', { ops: [{ op: 'add', id: 'f', type: 'finding', content: 'a: pool exhausted' }] }),
      toolCallResponse('c3', 'context_history', { op: 'fold', steps: ['1.1'], summary: 'read a -> f' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sc-old'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'go')
    const live = agent.session.deriveMessages()
    // The same session as 0.1.x logged it: self-context/* names, not ignorable.
    const old = agent.session.snapshotEvents().map((event) => {
      const { ignorable: _ignorable, ...rest } = event as typeof event & { ignorable?: boolean }
      return rest.type.startsWith('plugin:dsh-self-context/') ? { ...rest, type: rest.type.replace('plugin:dsh-self-context/', 'self-context/') } : rest
    })
    expect(() => validateStoredEvents({ id: 'sc-old' } as never, JSON.parse(JSON.stringify(old)) as never)).toThrow(/unknown to this harness/)

    // DSH's own store writes the session (its header in a frame of its own); the
    // events go after it as one more frame, as DSH appends a batch.
    const root = mkdtempSync(join(tmpdir(), 'sc-repair-'))
    const store = await openStore(root)
    const handle = await store.create({ version: 4, id: 'sc-old', createdAt: Date.now(), cwd: root, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' })
    // DSH writes the log once a session has its first event.
    await handle.append([old[0]])
    await handle.close()
    const project = readdirSync(root).find((name) => name.startsWith('--'))!
    const log = join(root, project, 'sc-old', 'session.v4.jsonl.zstd')
    appendFileSync(log, execFileSync('zstd', ['-q', '-c'], { input: old.slice(1).map((event) => JSON.stringify(event)).join('\n') + '\n' }))
    expect((await store.list()).map((s: { header: { id: string } }) => s.header.id)).toEqual(['sc-old'])

    const repair = (): string => execFileSync('python3', [join(import.meta.dirname, '..', 'scripts', 'repair.py'), root]).toString()
    expect(repair()).toContain('(2 events)')
    // DSH still lists it (a header not in a frame of its own hid it) and reads it whole.
    const fresh = await openStore(root)
    expect((await fresh.list()).map((s: { header: { id: string } }) => s.header.id)).toEqual(['sc-old'])
    expect(statSync(log).mode & 0o777).toBe(0o600)
    const reader = await fresh.open('sc-old', 'read')
    const lines = (await reader.read()).events as never
    await reader.close()
    expect(() => validateStoredEvents({ id: 'sc-old' } as never, lines)).not.toThrow()
    const reopened = rebuild('sc-old-2', lines)
    expect(reopened.deriveMessages()).toEqual(live)
    // Running it again changes nothing.
    expect(repair()).toContain('1 clean')

    // A log the previous version of the script rewrote as one frame is put right.
    copyFileSync(log, `${log}.good`)
    writeFileSync(log, execFileSync('zstd', ['-q', '-c'], { input: execFileSync('zstd', ['-dcq', log]) }))
    expect(await (await openStore(root)).list()).toEqual([])
    expect(existsSync(`${log}.bak-self-context`)).toBe(true)
    expect(repair()).toContain('reframed')
    expect(readFileSync(log)).toEqual(readFileSync(`${log}.good`))
    expect((await (await openStore(root)).list()).map((s: { header: { id: string } }) => s.header.id)).toEqual(['sc-old'])
  })
})

