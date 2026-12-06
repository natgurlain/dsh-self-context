#!/usr/bin/env python3
"""
Make sessions written by dsh-self-context 0.1.0/0.1.1 readable by DSH again.

Those versions logged `self-context/graph|fold|unfold` events, which DSH does
not know, so DSH refuses to reopen such a session from disk (after a restart,
or when anything reads it cold): "event type ... unknown to this harness".
0.1.2+ logs them as DSH plugin records instead. This rewrites the old events
in place into that form: `plugin:dsh-self-context/<name>`, `ignorable: true`;
seq, time and data are unchanged, so the graph and folds stay as they were.

A session DSH has open (its session.lock is held) is skipped: run again once
it is closed. The lock is held while a log is rewritten. Each changed log is
kept as `session.v4.jsonl.zstd.bak-self-context` unless --no-backup.

DSH reads a session's header from the log's first zstd frame alone and lists
no session whose first frame holds anything else, so the header is written
in a frame of its own and the events in the next. Logs that 0.1.2's version of
this script wrote as one frame (they have a `.bak-self-context` next to them)
are rewritten the same way.

    python3 scripts/repair.py [~/.dsh/sessions] [--dry-run]
"""

import argparse
import fcntl
import json
import os
import shutil
import subprocess
import sys

LOG = 'session.v4.jsonl.zstd'
OLD = ('self-context/graph', 'self-context/fold', 'self-context/unfold')


def decode(path):
    return subprocess.run(['zstd', '-dcq', path], capture_output=True, check=True).stdout


def frame(data):
    return subprocess.run(['zstd', '-q', '-c'], input=data, capture_output=True, check=True).stdout


def encode(data, path):
    """Write a log as DSH does: the header line in a frame of its own, then the events."""
    header, sep, body = data.partition(b'\n')
    with open(path, 'wb') as out:
        out.write(frame(header + sep))
        if body:
            out.write(frame(body))


def header_framed(path, raw):
    """Whether the log's first frame holds exactly its header line."""
    first = raw.partition(b'\n')[0] + b'\n'
    with open(path, 'rb') as f:
        return f.read(len(frame(first))) == frame(first)


def repaired_lines(raw):
    out, changed = [], 0
    for line in raw.split(b'\n'):
        if b'"self-context/' in line:
            event = json.loads(line)
            if event.get('type') in OLD:
                event['type'] = 'plugin:dsh-self-context/' + event['type'].split('/', 1)[1]
                event['ignorable'] = True
                line = json.dumps(event, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                changed += 1
        out.append(line)
    return b'\n'.join(out), changed


def repair(folder, dry_run, backup):
    path = os.path.join(folder, LOG)
    raw = decode(path)
    # Repaired before as one frame: DSH cannot list it until the header has its own frame.
    reframe = os.path.exists(path + '.bak-self-context') and not header_framed(path, raw)
    if b'"self-context/' not in raw and not reframe:
        return 'clean', 0
    lock = open(os.path.join(folder, 'session.lock'), 'a')
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return 'in use', 0
        raw = decode(path)
        data, changed = repaired_lines(raw)
        if changed == 0 and not reframe:
            return 'clean', 0
        if dry_run:
            return ('would repair', changed) if changed else ('would reframe', 0)
        tmp = path + '.repair-tmp'
        encode(data, tmp)
        if decode(tmp) != data:
            os.remove(tmp)
            raise RuntimeError(f'{path}: rewritten log did not read back identically')
        if not header_framed(tmp, data):
            os.remove(tmp)
            raise RuntimeError(f'{path}: rewritten log does not start with a header frame')
        if backup and not os.path.exists(path + '.bak-self-context'):
            shutil.copy2(path, path + '.bak-self-context')
        os.chmod(tmp, 0o600)  # as DSH writes its logs
        os.replace(tmp, path)
        return ('repaired', changed) if changed else ('reframed', 0)
    finally:
        lock.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('root', nargs='?', default=os.path.expanduser('~/.dsh/sessions'))
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--no-backup', action='store_true')
    args = parser.parse_args()
    counts = {}
    for folder, _dirs, files in os.walk(args.root):
        if LOG not in files:
            continue
        status, changed = repair(folder, args.dry_run, not args.no_backup)
        counts[status] = counts.get(status, 0) + 1
        if status != 'clean':
            print(f'{status}: {os.path.relpath(folder, args.root)}' + (f' ({changed} events)' if changed else ''))
    print(', '.join(f'{n} {s}' for s, n in sorted(counts.items())) or 'no sessions')
    sys.exit(1 if counts.get('in use') else 0)


if __name__ == '__main__':
    main()
