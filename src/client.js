/**
 * Browser half of dsh-self-context: the **Context** pane.
 *
 * A tab of the right sidebar shows how the agent manages its own context in
 * the open conversation: its notes (the working graph), the steps it folded
 * and the latest changes. A short section of the Session panel opens it; the
 * tab has a switch that hides the section. Both only read: the values come
 * from the `selfContext` Session projection (view.ts), which DSH keeps current.
 *
 * Hand-written for DSH's module loader (no bundling): the build copies it to
 * lib/client.js.
 */
window.__ModuleLoader__.load({
  id: '@natgurlain/dsh-self-context',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useState, useSyncExternalStore } = React

    const ID = 'dsh-self-context'
    const KIND = 'self-context'
    const NS = 'self-context'
    const SECTION_KEY = 'dsh-self-context.section'
    /** Steps without a change after which the notes count as old. */
    const OLD_AFTER = 40
    /** Hidden calls listed per fold. */
    const MAX_CALLS = 5

    const dictionaries = {
      en: {
        title: 'Context',
        description: 'The agent’s notes and folded steps',
        'empty.title': 'Nothing here yet',
        'empty.body': 'On longer tasks the agent writes down goals, findings and plans here, and folds finished steps into one line. It decides when; short conversations often need neither.',
        'stat.notes': 'Notes',
        'stat.folded': 'Steps folded',
        'stat.hidden': 'Text hidden',
        'stat.compactions': 'Compactions',
        'stat.compactionsHint': 'Times DSH replaced older history with a summary. The notes stay.',
        'fresh.now': 'Notes changed in the latest step',
        'fresh.ago': 'Notes last changed {n} of {total} steps ago',
        'fresh.old': 'The notes may be out of date. Ask the agent to update its working graph.',
        'fresh.none': 'The agent has written no notes in {total} steps',
        notes: 'Notes',
        'notes.hint': 'The agent still sees these after older steps are folded or compacted.',
        restsOn: 'Also rests on {ids}',
        latest: 'Changed last',
        folds: 'Folded steps',
        'folds.hint': 'The agent sees only these lines and can bring the steps back.',
        'folds.none': 'No steps are folded.',
        step: 'Step {steps}',
        steps: 'Steps {steps}',
        chars: '{n} characters',
        more: '{n} more',
        changes: 'Recent changes',
        'kind.add': 'Added',
        'kind.edit': 'Changed',
        'kind.link': 'Linked',
        'kind.remove': 'Removed',
        'kind.restore': 'Restored',
        'kind.fold': 'Folded',
        'kind.unfold': 'Unfolded',
        showSection: 'Show a summary in the session panel',
        open: 'Open',
        line: '{notes} notes · {folded} steps folded',
      },
      zh: {
        title: '上下文',
        description: '智能体的笔记与已折叠步骤',
        'empty.title': '暂无内容',
        'empty.body': '在较长的任务中，智能体会在这里记录目标、发现和计划，并把完成的步骤折叠成一行。何时使用由它决定；简短的对话通常不需要。',
        'stat.notes': '笔记',
        'stat.folded': '已折叠步骤',
        'stat.hidden': '隐藏文本',
        'stat.compactions': '压缩次数',
        'stat.compactionsHint': 'DSH 用摘要替换较早历史的次数。笔记会保留。',
        'fresh.now': '最近一步更新了笔记',
        'fresh.ago': '笔记上次更新于 {n} 步之前（共 {total} 步）',
        'fresh.old': '笔记可能已过时。可以让智能体更新它的工作图。',
        'fresh.none': '{total} 步中智能体没有写笔记',
        notes: '笔记',
        'notes.hint': '较早步骤被折叠或压缩后，智能体仍能看到这些内容。',
        restsOn: '还依据 {ids}',
        latest: '最近更新',
        folds: '已折叠步骤',
        'folds.hint': '智能体只看到这些摘要，并可恢复原步骤。',
        'folds.none': '没有已折叠的步骤。',
        step: '步骤 {steps}',
        steps: '步骤 {steps}',
        chars: '{n} 个字符',
        more: '另外 {n} 项',
        changes: '最近变更',
        'kind.add': '新增',
        'kind.edit': '修改',
        'kind.link': '关联',
        'kind.remove': '移除',
        'kind.restore': '恢复',
        'kind.fold': '折叠',
        'kind.unfold': '展开',
        showSection: '在会话面板中显示摘要',
        open: '打开',
        line: '{notes} 条笔记 · 已折叠 {folded} 步',
      },
    }

    /** The bound translator fills no placeholders itself when given none. */
    function say(t, key, values = {}) {
      let text = typeof t === 'function' ? t(key) : dictionaries.en[key]
      if (typeof text !== 'string') text = dictionaries.en[key] ?? key
      for (const [name, value] of Object.entries(values)) text = text.replace(`{${name}}`, String(value))
      return text
    }

    function compact(n) {
      return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`
    }

    const foldedSteps = view => view.folds.reduce((sum, fold) => sum + fold.steps.length, 0)
    const hiddenChars = view => view.folds.reduce((sum, fold) => sum + fold.chars, 0)
    /** When the most recently changed live note changed (a removal changes no live note). */
    const latestStep = view => Math.max(-1, ...view.notes.map(note => note.step))
    const used = view => view.notes.length > 0 || view.folds.length > 0 || view.changes.length > 0

    /** Whether the Session panel shows the section: one choice for every conversation. */
    const section = (() => {
      const listeners = new Set()
      let shown = true
      try { shown = localStorage.getItem(SECTION_KEY) !== 'off' } catch { /* storage blocked: keep the default */ }
      return {
        get: () => shown,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        set: (next) => {
          shown = next
          try { localStorage.setItem(SECTION_KEY, next ? 'on' : 'off') } catch { /* kept until reload */ }
          for (const listener of listeners) listener()
        },
      }
    })()
    const useSection = () => useSyncExternalStore(section.subscribe, section.get)

    /** Notes nested under the first note they rest on; a cycle or a removed parent makes a root. */
    function nest(notes) {
      const byId = new Map(notes.map(note => [note.id, note]))
      const parentOf = (note) => note.parents.find(id => id !== note.id && byId.has(id))
      const children = new Map()
      const roots = []
      for (const note of notes) {
        const seen = new Set([note.id])
        let up = parentOf(note)
        while (up !== undefined && !seen.has(up)) { seen.add(up); up = parentOf(byId.get(up)) }
        const parent = up === undefined ? parentOf(note) : undefined
        if (parent === undefined) roots.push(note)
        else children.set(parent, [...children.get(parent) ?? [], note])
      }
      const rows = []
      const visit = (note, depth, parent) => {
        rows.push({ note, depth, others: note.parents.filter(id => id !== parent && byId.has(id)) })
        for (const child of children.get(note.id) ?? []) visit(child, depth + 1, note.id)
      }
      for (const root of roots) visit(root, 0, undefined)
      return rows
    }

    /** Text cut to a few lines; a press shows all of it. */
    function Clamp({ text }) {
      const [open, setOpen] = useState(false)
      if (text.length < 160) return h('p', { className: 'dshSCText' }, text)
      return h('button', { type: 'button', className: 'dshSCText dshSCMore', 'data-open': open ? '' : undefined, 'aria-expanded': open, onClick: () => { setOpen(!open) } }, text)
    }

    function Stat({ label, value, hint }) {
      return h('div', { className: 'dshSCStat', title: hint }, h('dt', null, label), h('dd', null, value))
    }

    function Part({ title, hint, children }) {
      return h('section', { className: 'dshSCPart' }, h('h3', null, title), hint === undefined ? null : h('p', { className: 'dshSCHint' }, hint), children)
    }

    function Freshness({ view, t }) {
      if (view.notesStep === undefined) return h('p', { className: 'dshSCHint' }, say(t, 'fresh.none', { total: view.steps }))
      const ago = view.steps - view.notesStep
      return h('div', null,
        h('p', { className: 'dshSCHint' }, ago <= 1 ? say(t, 'fresh.now') : say(t, 'fresh.ago', { n: ago, total: view.steps })),
        ago >= OLD_AFTER && view.notes.length > 0 ? h('p', { className: 'dshSCOld', role: 'status' }, say(t, 'fresh.old')) : null)
    }

    function ContextBody({ useProjection, t }) {
      const view = useProjection('selfContext')
      const shown = useSection()
      const toggle = h('label', { className: 'dshSCToggle' },
        h('input', { type: 'checkbox', checked: shown, onChange: (event) => { section.set(event.target.checked) } }), say(t, 'showSection'))
      if (view === undefined || view === null || !used(view)) {
        return h('div', { className: 'dshSC' }, h('div', { className: 'dshSCEmpty' }, h('h3', null, say(t, 'empty.title')), h('p', null, say(t, 'empty.body'))), toggle)
      }
      const latest = latestStep(view)
      return h('div', { className: 'dshSC' },
        h('dl', { className: 'dshSCStats' },
          h(Stat, { label: say(t, 'stat.notes'), value: view.notes.length }),
          h(Stat, { label: say(t, 'stat.folded'), value: foldedSteps(view) }),
          h(Stat, { label: say(t, 'stat.hidden'), value: compact(hiddenChars(view)) }),
          h(Stat, { label: say(t, 'stat.compactions'), value: view.compactions, hint: say(t, 'stat.compactionsHint') })),
        h(Freshness, { view, t }),
        view.notes.length === 0 ? null : h(Part, { title: say(t, 'notes'), hint: say(t, 'notes.hint') },
          h('ul', { className: 'dshSCList' }, nest(view.notes).map(({ note, depth, others }) => h('li', {
            key: note.id, className: 'dshSCNote', style: { marginInlineStart: `${Math.min(depth, 5) * 14}px` }, 'data-done': /^(done|failed|dropped|closed)$/i.test(note.status ?? '') ? '' : undefined,
          },
            h('div', { className: 'dshSCRow' },
              h('span', { className: 'dshSCType', 'data-type': note.type }, note.type),
              note.status === undefined ? null : h('span', { className: 'dshSCStatus' }, note.status),
              h('span', { className: 'dshSCId' }, note.id),
              note.step === latest ? h('span', { className: 'dshSCNew', role: 'img', 'aria-label': say(t, 'latest'), title: say(t, 'latest') }) : null),
            h(Clamp, { text: note.content }),
            others.length === 0 ? null : h('p', { className: 'dshSCHint' }, say(t, 'restsOn', { ids: others.join(', ') })))))),
        h(Part, { title: say(t, 'folds'), hint: view.folds.length === 0 ? say(t, 'folds.none') : say(t, 'folds.hint') },
          view.folds.length === 0 ? null : h('ul', { className: 'dshSCList' }, view.folds.map(fold => h('li', { key: fold.steps.join(), className: 'dshSCNote' },
            h('div', { className: 'dshSCRow' },
              h('span', { className: 'dshSCType' }, say(t, fold.steps.length === 1 ? 'step' : 'steps', { steps: fold.steps.join(', ') })),
              h('span', { className: 'dshSCId' }, say(t, 'chars', { n: compact(fold.chars) }))),
            h(Clamp, { text: fold.summary }),
            fold.calls.length === 0 ? null : h('ul', { className: 'dshSCCalls' },
              fold.calls.slice(0, MAX_CALLS).map((call, index) => h('li', { key: index, title: call }, call)),
              fold.calls.length <= MAX_CALLS ? null : h('li', { title: fold.calls.slice(MAX_CALLS).join('\n') }, say(t, 'more', { n: fold.calls.length - MAX_CALLS }))))))),
        h(Part, { title: say(t, 'changes') },
          h('ol', { className: 'dshSCChanges' }, view.changes.map((change, index) => h('li', { key: `${change.time}-${index}`, title: change.text },
            h('time', { dateTime: new Date(change.time).toISOString() }, new Date(change.time).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
            h('span', null, `${say(t, `kind.${change.kind}`)} ${change.subject}`))))),
        toggle)
    }

    function ContextSection({ useProjection, t, open, dismissOverlay }) {
      const view = useProjection('selfContext')
      const shown = useSection()
      if (!shown || view === undefined || view === null || !used(view)) return null
      const latest = latestStep(view)
      const current = view.notes.findLast(note => note.step === latest)
      return h('div', { className: 'dshSCSection' },
        h('div', { className: 'dshSCSectionText' },
          h('p', null, say(t, 'line', { notes: view.notes.length, folded: foldedSteps(view) })),
          current === undefined ? null : h('p', { className: 'dshSCHint dshSCOneLine', title: current.content }, current.content)),
        typeof open !== 'function' ? null : h('button', { type: 'button', className: 'dshSCOpen', onClick: () => { dismissOverlay?.(); open() } }, say(t, 'open')))
    }

    function ContextIcon({ size }) {
      const s = typeof size === 'number' ? size : 16
      return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, stroke: 'currentColor', strokeWidth: 1.3 },
        h('path', { d: 'M5.6 4.8l4.2 1.6M9.9 8.6l-3.6 2.6M4.3 5.8l.7 4.6' }),
        h('circle', { cx: 4, cy: 4.2, r: 1.7 }), h('circle', { cx: 11.4, cy: 7.2, r: 1.9 }), h('circle', { cx: 5.2, cy: 12, r: 1.6 }))
    }

    function installStyle() {
      if (typeof document === 'undefined') return () => {}
      const style = document.createElement('style')
      style.dataset.plugin = ID
      style.textContent = [
        '.dshSC{box-sizing:border-box;height:100%;overflow:auto;display:flex;flex-direction:column;gap:16px;padding:16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
        '.dshSC>*{flex:none}.dshSC p,.dshSC h3,.dshSC dl,.dshSC dd,.dshSC ul,.dshSC ol,.dshSCSection p{margin:0;padding:0}.dshSC ul,.dshSC ol{list-style:none}',
        '.dshSC h3{font-size:13px;font-weight:600}',
        '.dshSCEmpty{display:flex;flex-direction:column;gap:6px;color:var(--dsw-alias-label-secondary)}',
        '.dshSCStats{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:8px}',
        '.dshSCStat dt{color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap}',
        '.dshSCStat dd{font-size:18px;font-weight:600;line-height:26px;font-variant-numeric:tabular-nums}',
        '.dshSCHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
        '.dshSCOld{margin-top:4px!important;font-size:12px;line-height:18px;color:#b45309}body[data-ds-dark-theme] .dshSCOld{color:#fbbf24}',
        '.dshSCPart{display:flex;flex-direction:column;gap:6px}',
        '.dshSCList{display:flex;flex-direction:column;gap:8px}',
        '.dshSCNote{min-width:0;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px}',
        '.dshSCNote[data-done] .dshSCText{color:var(--dsw-alias-label-secondary)}',
        '.dshSCRow{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:18px}',
        '.dshSCType{--c:#64748b;flex:none;max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-inline-start:8px;border-inline-start:3px solid var(--c);font-weight:600}',
        '.dshSCType[data-type=goal],.dshSCType[data-type=subgoal]{--c:#257de0}.dshSCType[data-type=finding],.dshSCType[data-type=answer]{--c:#00a888}.dshSCType[data-type=plan],.dshSCType[data-type=lead]{--c:#8b5cf6}.dshSCType[data-type=hypothesis]{--c:#f59e0b}.dshSCType[data-type=deadend]{--c:#dc2626}',
        '.dshSCStatus{flex:none;padding:0 6px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
        '.dshSCId{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}',
        '.dshSCNew{flex:none;width:7px;height:7px;border-radius:50%;background:#257de0}',
        '.dshSCText{margin-top:4px!important;overflow-wrap:anywhere;white-space:pre-wrap}',
        '.dshSCMore{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;width:100%;padding:0;border:none;background:none;color:inherit;font:inherit;text-align:start;cursor:pointer}.dshSCMore[data-open]{display:block}',
        '.dshSCCalls{margin-top:4px!important;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;line-height:17px}.dshSCCalls li{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshSCChanges li{display:flex;gap:10px;font-size:12px;line-height:20px}.dshSCChanges time{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}.dshSCChanges span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshSCToggle{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}',
        '.dshSCSection{display:flex;align-items:center;gap:8px;font-size:13px;line-height:20px}.dshSCSectionText{flex:1;min-width:0}',
        '.dshSCOneLine{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshSCOpen{flex:none;height:26px;padding:0 10px;border:none;border-radius:13px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}.dshSCOpen:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      ].join('\n')
      document.head.append(style)
      return () => { style.remove() }
    }

    function apply(ctx) {
      ctx.effect(() => installStyle(), 'self-context: pane styles')
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'self-context: dictionaries')
      const t = ctx.locale.bind(NS)
      let openPane
      ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
        scope.effect(() => scope.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          title: () => t('title'),
          guide: [{ id: 'context', order: 60, title: () => t('title'), description: () => t('description'), icon: ContextIcon }],
        }), 'self-context: sidebar tab')
        scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, ContextBody))
        scope.effect(() => {
          openPane = () => { scope.sidebarRight.openTab(KIND) }
          return () => { openPane = undefined }
        }, 'self-context: open the pane')
      })
      ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
        name: 'conversation.session.panel.section',
        id: ID,
        order: 260,
        label: () => t('title'),
        locale: NS,
        inject: () => ({ open: () => { openPane?.() } }),
      }, ContextSection))
    }

    module.exports.apply = apply
    module.exports.inject = ['slots', 'locale']
    module.exports.nest = nest
    return module.exports
  },
})
