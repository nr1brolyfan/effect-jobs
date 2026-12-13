"""Serial Linux qualification calls own detached descendants through subreaping."""
import ctypes
import hashlib
import os
import pathlib
import signal
import subprocess
import tempfile
import time


class ResourceCleanupError(RuntimeError):
    pass


def process_table():
    rows = {}
    for entry in pathlib.Path('/proc').iterdir():
        if entry.name.isdecimal():
            try:
                fields = (entry / 'stat').read_text().rsplit(')', 1)[1].split()
                rows[int(entry.name)] = (int(fields[1]), fields[19], fields[0])
            except (FileNotFoundError, ProcessLookupError):
                pass
    return rows


def run(args, *, cwd=None, env=None, stdout=None, stderr=None, timeout, receipt):
    # Calls must be serial within the wrapper: adopted children belong to this
    # one invocation. Processes already present are never claimed.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'subreaper setup failed')
    before = process_table()
    owned = {}
    process = None
    operation = None
    result = None
    errors = []

    def discover():
        table = process_table()
        parents = {os.getpid()}
        for _ in range(len(table) + 1):
            found = {pid for pid, row in table.items()
                     if row[0] in parents and (pid not in before or row[1] != before[pid][1])}
            if found <= parents:
                break
            parents.update(found)
        for pid in parents - {os.getpid()}:
            if pid in table:
                owned.setdefault(pid, table[pid][1])
        return table

    def remaining():
        table = discover()
        return [pid for pid, ticks in owned.items()
                if pid in table and table[pid][1] == ticks]

    def reap(pids):
        if process is not None:
            process.poll()
        for pid in pids:
            if process is not None and pid == process.pid:
                continue
            try:
                os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                pass

    try:
        process = subprocess.Popen(args, cwd=cwd, env=env, stdout=stdout,
                                   stderr=stderr, start_new_session=True)
        discover()
        deadline = time.monotonic() + timeout
        while True:
            discover()
            budget = deadline - time.monotonic()
            if budget <= 0:
                raise subprocess.TimeoutExpired(args, timeout)
            try:
                result = process.wait(timeout=min(.05, budget))
                break
            except subprocess.TimeoutExpired:
                pass
    except BaseException as error:
        operation = error
    finally:
        try:
            reap(remaining())
            if remaining():
                for sig, bound in [(signal.SIGTERM, 2), (signal.SIGKILL, 3)]:
                    deadline = time.monotonic() + bound
                    while True:
                        pids = remaining()
                        if not pids:
                            break
                        if any(pid == os.getpid() or (pid in before and before[pid][1] == owned[pid])
                               for pid in pids):
                            raise ResourceCleanupError('protected process in owned tree')
                        for pid in pids:
                            # Recheck start ticks immediately before signalling.
                            row = process_table().get(pid)
                            if row and row[1] == owned[pid] and row[2] not in ('Z', 'X'):
                                try:
                                    os.kill(pid, sig)
                                except ProcessLookupError:
                                    pass
                        reap(pids)
                        if time.monotonic() >= deadline:
                            break
                        time.sleep(.02)
                reap(remaining())
                if remaining():
                    raise ResourceCleanupError('owned processes remain')
        except BaseException as error:
            errors.append(type(error).__name__)
        receipt.update(ownedProcesses=[{'pid': pid, 'startTicks': ticks}
                                       for pid, ticks in sorted(owned.items())],
                       absentVerified=not errors, errors=errors)
    if errors:
        raise ResourceCleanupError('process cleanup failed') from operation
    if operation:
        raise operation
    return result


def recorded(row, directory, args, env, config, timeout, *, max_chars=None):
    """Keep process evidence and a redacted log even if the child times out."""
    cleanup = {}
    row.update(command=list(map(str, args)), exit=None, processCleanup=cleanup)
    with tempfile.TemporaryFile(mode='w+', dir=directory, errors='replace') as stream:
        try:
            row['exit'] = run(args, cwd=pathlib.Path(__file__).resolve().parents[4], env=env,
                              stdout=stream, stderr=stream, timeout=timeout, receipt=cleanup)
        except subprocess.TimeoutExpired:
            row['exit'] = 'timeout'
            raise
        finally:
            stream.seek(0)
            text = stream.read()
            row['passwordExposed'] = config['password'] in text
            for key in ['password', 'encryptionKey', 'fingerprintKey', 'cursorKey']:
                if key in config:
                    text = text.replace(config[key], '[REDACTED]')
            log = directory / (row['label'] + '.log')
            log.write_text(text[:max_chars])
            row.update(logSha256=hashlib.sha256(log.read_bytes()).hexdigest(),
                       childProcessGroupAbsent=cleanup.get('absentVerified', False))
    if row['passwordExposed'] or not row['childProcessGroupAbsent']:
        raise ResourceCleanupError('child evidence failed')
    return row['exit']


if __name__ == '__main__':
    import argparse
    import json

    parser = argparse.ArgumentParser()
    parser.add_argument('timeout', type=int)
    parser.add_argument('receipt', type=pathlib.Path)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    options = parser.parse_args()
    result = {}

    def interrupt(signum, frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    with options.receipt.open('x') as stream:
        try:
            raise SystemExit(run(options.command, timeout=options.timeout, receipt=result))
        finally:
            json.dump(result, stream)
