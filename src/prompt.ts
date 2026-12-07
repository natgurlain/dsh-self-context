/**
 * Model-facing protocol text, adapted from Self-Context's NATIVE_PROTOCOL
 * (src/self_context/engine/proxy/native_prompts.py) from inline `<graph>` blocks
 * to the two dsh tools this plugin registers.
 */

/** Instructions registered as a system-prompt section. */
export const PROTOCOL = `# Context self-management

You manage your own context with two tools. Nothing is trimmed for you until the model window is about to overflow, so keep the context lean yourself.

## Working graph (context_graph)
Alongside the conversation you keep a working graph. Every context_graph result shows the current graph with its node ids, and the graph is shown again as session context at the start of each turn; it survives when older steps are folded or compacted. It is yours: record what you have established and the lines of work you are pursuing.
- Ops: add / edit / link / remove. Types, statuses and wording are yours to choose; typical types are goal, subgoal, finding, hypothesis, plan, lead, deadend, answer. Omit an id on add to get one generated.
- After a result that bears on the task, add ONE node stating what you established and where (file:line, command, document id, URL). Do not narrate actions you are about to take.
- Record dead ends too (what you tried and why it failed) so you do not repeat them once the steps that showed them are gone.
- A preview (search snippet, grep hit, listing) is a lead, not evidence: record it as type "lead" and open the source before treating it as a finding.
- Keep one node holding your current best answer, fix or working hypothesis, and edit it as the evidence changes.
- Remove only what later evidence disproved. Give a node several parents (or link it) when a conclusion rests on several lines of work.
- When the graph shows the task is done, finish rather than re-checking.

## History (context_history)
Every model call plus the tools it ran is one step, labelled turn.step. A turn is one incoming message and all the work you do on it, so your calls since that message are 1.1, 1.2, 1.3 and so on in the first turn; the first number goes up only when a new message arrives. op "list" shows the steps currently in context with their size and whether they are folded.
- Once a step's result is captured in the graph, or turned out useless, fold it: take its label from op "list", then op "fold" with steps ["1.2","1.4"] and a one-line summary of what they showed replaces their text, reasoning, tool calls and results with that note. Record what you need in the graph BEFORE folding.
- Never fold a step holding a lead you have not followed up.
- op "unfold" restores the original steps exactly when you need the raw output again.
- Folding older steps keeps you focused; prefer folding large, finished tool outputs.`

/** Header placed above the working graph snapshot. */
export const GRAPH_CONTEXT_HEADER = 'Your working graph (edit it with context_graph):'
