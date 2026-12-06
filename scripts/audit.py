#!/usr/bin/env python3
"""
Audit how dsh-self-context behaves in real DSH sessions.

Reads every session log under a DSH sessions folder (multi-frame zstd, so it
shells out to the zstd CLI) and reports, per session that loaded the plugin:
tool calls and their errors, graph/fold/unfold events, and whether the graph
reached the model at the start of later turns. Exit code 1 when it finds a
problem, so it can run on a schedule.

    python3 scripts/audit.py [~/.dsh/sessions] [--since-hours N] [--json]
"""

import argparse
import json
import os
import subprocess
import sys
import time

GRAPH_HEADER = 'Your working graph (edit it with context_graph):'
PROTOCOL_MARK = 'Working graph (context_graph)'
TOOLS = ('context_graph', 'context_history')


def events(path):
    out = subprocess.run(['zstd', '-dcq', path], capture_output=True, check=False).stdout
    for line in out.splitlines():
        try:
            yield json.loads(line)
        except ValueError:
            continue


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(part.get('text', '') for part in content if isinstance(part, dict))
    return ''


def audit(path):
    calls = {}
    report = {
        'session': path, 'loaded': False, 'calls': {t: 0 for t in TOOLS}, 'errors': [],
        'graph': 0, 'fold': 0, 'unfold': 0, 'turnsAfterGraph': 0, 'turnsShowingGraph': 0,
        'pluginErrors': [], 'lastTime': 0,
    }
    graph_seen = False
    for event in events(path):
        kind = event.get('type', '')
        data = event.get('data') or {}
        report['lastTime'] = max(report['lastTime'], event.get('time') or 0)
        raw = None
        if kind in ('system/message', 'developer/message') and not report['loaded']:
            raw = json.dumps(data)
            if PROTOCOL_MARK in raw or '"context_graph"' in raw:
                report['loaded'] = True
        if kind == 'tool/call' and data.get('name') in TOOLS:
            report['loaded'] = True
            report['calls'][data['name']] += 1
            calls[data.get('callId')] = (data['name'], data.get('arguments', '')[:200])
        elif kind == 'tool/result':
            message = data.get('message') or {}
            call = calls.get(message.get('toolCallId'))
            if call and message.get('isError'):
                report['errors'].append({'seq': event.get('seq'), 'tool': call[0], 'args': call[1], 'error': text_of(message.get('content'))[:300]})
        elif kind.startswith('self-context/'):
            name = kind.split('/', 1)[1]
            if name in ('graph', 'fold', 'unfold'):
                report[name] += 1
            if name == 'graph':
                graph_seen = True
        elif kind == 'user/message' and graph_seen:
            report['turnsAfterGraph'] += 1
            if GRAPH_HEADER in text_of(data.get('content')):
                report['turnsShowingGraph'] += 1
        if raw is None and 'self-context' in kind and 'error' in kind:
            report['pluginErrors'].append({'seq': event.get('seq'), 'type': kind})
    return report


def problems(report, fixed_after_ms):
    found = [f"{e['tool']} error at seq {e['seq']}: {e['error']}" for e in report['errors']]
    found += [f"plugin event {e['type']} at seq {e['seq']}" for e in report['pluginErrors']]
    # The graph must reach the model at the start of a turn once it exists
    # (checked only for sessions active after the 0.1.0 fix).
    if report['turnsAfterGraph'] > 0 and report['turnsShowingGraph'] == 0 and report['lastTime'] >= fixed_after_ms:
        found.append(f"graph exists but none of {report['turnsAfterGraph']} later turn(s) showed it")
    return found


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('root', nargs='?', default=os.path.expanduser('~/.dsh/sessions'))
    parser.add_argument('--since-hours', type=float, default=0, help='only sessions written in this window')
    parser.add_argument('--fixed-after', type=int, default=1796568800000, help='ms time of the graph-context fix')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    cutoff = time.time() - args.since_hours * 3600 if args.since_hours else 0
    reports = []
    for folder, _dirs, files in os.walk(args.root):
        if 'session.v4.jsonl.zstd' not in files:
            continue
        path = os.path.join(folder, 'session.v4.jsonl.zstd')
        if os.path.getmtime(path) < cutoff:
            continue
        report = audit(path)
        if report['loaded']:
            report['problems'] = problems(report, args.fixed_after)
            reports.append(report)
    bad = [r for r in reports if r['problems']]
    if args.json:
        print(json.dumps({'sessions': reports, 'problems': len(bad)}, indent=2))
    else:
        total = {t: sum(r['calls'][t] for r in reports) for t in TOOLS}
        print(f"{len(reports)} session(s) with dsh-self-context; calls {total}; "
              f"graph {sum(r['graph'] for r in reports)}, fold {sum(r['fold'] for r in reports)}, unfold {sum(r['unfold'] for r in reports)}; "
              f"tool errors {sum(len(r['errors']) for r in reports)}")
        for r in reports:
            used = sum(r['calls'].values())
            if used or r['problems']:
                name = os.path.relpath(os.path.dirname(r['session']), args.root)
                print(f"- {name}: calls {r['calls']}, graph {r['graph']}, fold {r['fold']}, unfold {r['unfold']}, "
                      f"graph shown {r['turnsShowingGraph']}/{r['turnsAfterGraph']} later turns")
                for p in r['problems']:
                    print(f"    PROBLEM {p}")
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
