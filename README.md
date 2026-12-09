<img src="icon.svg" width="72" alt="">

# dsh-self-context

[![CI](https://github.com/natgurlain/dsh-self-context/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-self-context/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@natgurlain/dsh-self-context)](https://www.npmjs.com/package/@natgurlain/dsh-self-context)

[Self-Context](https://github.com/XMUDeepLIT/Self-Context) ([arXiv:2612.01681](https://arxiv.org/abs/2612.01681)) for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the agent keeps a **working graph** of what it has established and **folds** finished steps of its own history into one-line notes, with **lossless unfold**.

The original project is a gateway (an HTTP proxy) placed between a harness and the model. This plugin moves the same idea into dsh. It runs inside the agent, so you don't need a proxy, and dsh's session log stays the record of everything the model saw.

## How it works

```text
DeepSeek model  ⇄  dsh agent loop
                      │ tool calls          ▲ derived request (system + history + runtime context)
                      ▼                     │
              ┌─────────── dsh-self-context ───────────┐
              │ context_graph   → self-context/graph    │  G_t: working graph (projection unit)
              │ context_history → self-context/fold     │  F_t: critical history
              │                   self-context/unfold   │
              │ message projections (fold / unfold)     │  rewrite what the model sees, never the log
              │ prompt section + runtime context        │  protocol + current graph
              └─────────────────────────────────────────┘
                      │ append-only events
                      ▼
                 Session log  (raw history H_t, never rewritten)
```

| Paper | In dsh |
|---|---|
| Graph management 𝒢 (`<node op="add/edit/link/remove">`) | `context_graph` tool. Ops are logged as `self-context/graph` and folded by a Session projection unit. The graph is shown as dynamic runtime context, which dsh re-sends when it changes and restores after compaction. |
| History management 𝒯 (`<node op="fold/unfold" turns="k">`) | `context_history` tool (`list`, `fold`, `unfold`). A whole step (one model call, its reasoning, tool calls and paired results) becomes a summary note. Folds are `@messageProjection` events, like dsh's own image-offload plugin. |
| Native history H_t kept for lossless unfold | The session log is append-only. Unfold re-projects the original logged messages. |
| c_t = F_t ⊕ G_t | dsh derives each request as projected history plus the latest runtime-context snapshot holding the graph. |

Steps are labelled `turn.step`, so `3.2` means the second model call of the third turn. `context_history list` shows each step's label, size, tool calls and fold status.

What the model sees after a fold:

```text
assistant: [Folded step 1.2] read app.log: pool exhausted -> f1 [Original text, reasoning, tool calls and results hidden. Restore with context_history op="unfold" steps=["1.2"].]
           + tool-call blocks kept with arguments "{}" so call/result pairing stays valid
tool:      [Result folded into step 1.2.]
```

## Install

In the desktop app: **Plugins → Add plugin**, enter `@natgurlain/dsh-self-context`, then **Install**. From a terminal:

```sh
dsh plugin --profile <profile> add @natgurlain/dsh-self-context
dsh --profile <profile> --dump-config                       # shows a "# == @natgurlain/dsh-self-context" layer
```

Up to 0.3.0 the package was on npm as `dsh-self-context`, without the scope. That name gets no new versions: remove it and add `@natgurlain/dsh-self-context`. Conversations that used it keep their notes and folds.

To try it from a dsh source checkout without installing, add a patch file:

```yaml
- insert:
    - id: self-context
      name: '/absolute/path/to/dsh-self-context/src/index.ts'
```

```sh
pnpm dsh web --patch ./self-context.patch.yml
```

## The Context pane

Open the right sidebar and pick **Context** to see how the agent manages its context in the open conversation:

- how many notes it keeps, how many steps it folded and how much text that hid, and how often DSH compacted the conversation
- how many steps ago the notes last changed, with a hint when they may be out of date
- the notes themselves, nested by what they rest on
- each folded step's one-line summary and the calls behind it
- the latest changes

It only shows; it never changes what the agent sees. The session panel has a short **Context** section that opens the pane. A checkbox at the bottom of the pane turns that section off.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `instructions` | `true` | Add the Self-Context protocol to the system prompt. Set to `false` if your persona already explains it. |
| `instructionsOrder` | `9000` | System-prompt section order. |
| `showGraph` | `true` | Show the working graph as `required` runtime context. |
| `graphContextOrder` | `9000` | Runtime-context order. |
| `maxNodeContentChars` | `1000` | Characters kept per node. |
| `maxNodes` | `200` | Live node cap; `add` beyond it is rejected with a message to the model. |
| `maxSummaryChars` | `400` | Fold summary cap, the same as the paper's 400. |

## Behaviour and limits

- **Folds are validated twice.** The tool rejects unknown, running, already-folded or duplicate steps with a message to the model. The projection re-validates each fold before Session commits it, so a bad event can't enter the log.
- **Replay, resume and fork** rebuild the same view from the log. Detached readers pass `selfContextProjections` (exported from `@natgurlain/dsh-self-context/projection`) to `foldSurface()`. If the plugin is unloaded, readers see the raw history, so no data is lost.
- **Prompt cache.** Changing an old message ends DeepSeek cache reuse from that point, which is the same trade-off as in the paper. Folding big, finished outputs in batches costs less than folding one step at a time.
- **Graph snapshots.** Each graph change appends a fresh runtime-context snapshot, and earlier snapshots stay in history marked as superseded. Compaction clears them.
- **Thinking replay.** Folded assistant messages drop their reasoning blocks and the DeepSeek `replayState` signatures for them. Tool-call ids and names are kept.
- **Compaction.** `dsh-compaction-basic` still runs as a backstop when the window fills. Steps it summarizes leave the surface and can no longer be unfolded.
- **Image offload.** Unfolding a step whose tool results had images offloaded earlier brings back the original images. The image-offload plugin will offload them again if the route needs it.

## Development

The tests run the real dsh agent loop with a scripted model, against the published dsh packages:

```sh
pnpm install
pnpm run typecheck && pnpm test && pnpm run build
```

### Checking real sessions

`scripts/audit.py` reads DSH session logs and reports, for every conversation that loaded the plugin, its graph and history calls, the calls that failed, and whether each graph change reached the model at the start of a later turn (DSH sends session context again only when it changes, so one block per change is expected, not one per message). It exits 1 when it finds a problem:

```sh
python3 scripts/audit.py ~/.dsh/sessions --since-hours 24
```

It needs `python3` and the `zstd` command. Problems it found in real sessions so far are covered by tests: the graph not shown on dsh 0.2.2-rc.5, `ops` sent as a JSON string, operations without `op`, and sessions DSH could not reopen.

### Sessions from 0.1.0 and 0.1.1

Those versions logged the graph and folds under event names DSH does not know, and DSH refuses to reopen such a session from disk (after a restart it fails with `event type "self-context/graph" ... unknown to this harness`). 0.1.2 logs them as DSH plugin records. To make older sessions open again, run:

```sh
python3 scripts/repair.py ~/.dsh/sessions --dry-run   # list them
python3 scripts/repair.py ~/.dsh/sessions
```

It renames those events in place (seq, time and data unchanged), skips a session DSH has open (run it again later), and keeps each original as `session.v4.jsonl.zstd.bak-self-context`.

The repair script in 0.1.2 wrote each repaired log as a single zstd frame. DSH reads a log's header from its first frame alone, so it left those sessions out of its session list (they disappeared from the sidebar) though they still opened by id. From 0.1.3 the script writes the header in a frame of its own, as DSH does, and running it again puts right any log the 0.1.2 script rewrote (`reframed: ...`).

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-dreaming/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dreaming**](https://github.com/natgurlain/dsh-dreaming) | Turns past sessions into reviewed, versioned memory while you're idle |
| <img src="https://github.com/natgurlain/dsh-remote/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-remote**](https://github.com/natgurlain/dsh-remote) | Work on a remote machine over SSH; keys and models stay local |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |
| <img src="https://github.com/natgurlain/dsh-token-usage/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-token-usage**](https://github.com/natgurlain/dsh-token-usage) | Tokens by day, model, project and session, with a chart in Settings |
| <img src="https://github.com/natgurlain/dsh-prompt-improver/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-prompt-improver**](https://github.com/natgurlain/dsh-prompt-improver) | An Improve button for the composer that knows your project's files |
| <img src="https://github.com/natgurlain/dsh-code-checker/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-code-checker**](https://github.com/natgurlain/dsh-code-checker) | Shows the agent the type errors and missing imports an edit introduced, right after the edit |
| <img src="https://github.com/natgurlain/dsh-health-check/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-health-check**](https://github.com/natgurlain/dsh-health-check) | One page showing whether models, plugins, SSH hosts and the browser work |
| <img src="https://github.com/natgurlain/dsh-backup-model/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-backup-model**](https://github.com/natgurlain/dsh-backup-model) | When a model server can't be reached, requests go to a model you chose |

## Credits

This plugin implements **Self-Context: Graph-Based Context Self-Management for Long-Horizon Agents** by Ziheng Wang, Chengyi Yang, Renxu Bao, Zhishang Xiang, Chengsong Huang, Wenhao Li, Junnan Zhu, Delai Qiu, Yining Wang, Shengping Liu and Jinsong Su ([arXiv:2612.01681](https://arxiv.org/abs/2612.01681), [project page](https://self-context.github.io/), [Hugging Face](https://huggingface.co/papers/2612.01681), [code](https://github.com/XMUDeepLIT/Self-Context)).

The protocol text and graph semantics are adapted from [XMUDeepLIT/Self-Context](https://github.com/XMUDeepLIT/Self-Context) (Apache-2.0). The test model in `tests/mock-adapter.ts` is adapted from DeepSeek Harness, which is MIT-licensed.

If you use this plugin in research, please cite the paper:

```bibtex
@misc{wang2026self-context,
  title         = {Self-Context: Graph-Based Context Self-Management for Long-Horizon Agents},
  author        = {Ziheng Wang and Chengyi Yang and Renxu Bao and Zhishang Xiang and Chengsong Huang and Wenhao Li and Junnan Zhu and Delai Qiu and Yining Wang and Shengping Liu and Jinsong Su},
  year          = {2026},
  eprint        = {2612.01681},
  archivePrefix = {arXiv},
  primaryClass  = {cs.AI},
  url           = {https://arxiv.org/abs/2612.01681}
}
```
