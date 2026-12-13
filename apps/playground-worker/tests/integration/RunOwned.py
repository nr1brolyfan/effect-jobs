"""Foreground preview or one finite playground integration, on fresh local PostgreSQL."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess

import OwnedPostgres
from BrowserRunOwned import recorded_gate

root = Path(__file__).resolve().parents[4]


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def check_previous(directory, docker):
    prior = directory / 'owned-resource-receipt.json'
    if not prior.exists():
        return []
    contents = prior.read_text()
    (directory / ('prior-attempt-' + secrets.token_hex(4) + '.json')).write_text(contents)
    cid = json.loads(contents).get('containerId')
    if not cid:
        return []
    check = subprocess.run([docker, 'inspect', '--format', '{{.Id}}', cid],
                           capture_output=True, text=True, timeout=10)
    if not check.returncode or 'no such object' not in check.stderr.lower():
        raise RuntimeError('previous owned resource not absent')
    return [{'id': cid, 'absent': True}]


def record_inputs(directory):
    paths = subprocess.check_output(['git', 'ls-files', '-z', '-co', '--exclude-standard', 'src', 'apps',
                                     'packages/playground-contracts', 'package.json', 'bun.lock',
                                     'tsconfig.playground.json'], cwd=root, text=True).split('\0')
    inputs = {p: hashlib.sha256((root / p).read_bytes()).hexdigest()
              for p in sorted(set(paths)) if p and (root / p).is_file()}
    manifest = directory / 'gate-inputs.json'
    manifest.write_text(json.dumps(inputs, indent=2) + '\n')
    return hashlib.sha256(manifest.read_bytes()).hexdigest()


def qualify(preview=False, demo=False):
    directory = root / '.toolchain/integration'
    directory.mkdir(parents=True, exist_ok=True)
    expiry = None if preview else os.environ.get(
        'PLAYGROUND_DEADLINE', (now() + datetime.timedelta(minutes=15)).isoformat())
    docker = OwnedPostgres.client()
    pg = OwnedPostgres.Database(docker, 'UPVE-1872', expiry, user='integration_probe')
    receipt = {'owner': 'UPVE-1872', 'startedAt': now().isoformat(), 'expiry': expiry,
               'image': OwnedPostgres.image, 'storage': 'tmpfs', 'dockerClient': docker, 'status': 'FAIL'}
    try:
        if expiry is not None:
            deadline = datetime.datetime.fromisoformat(expiry.replace('Z', '+00:00'))
            if now() + datetime.timedelta(minutes=8) > deadline:
                raise RuntimeError('insufficient finite resource window')
        receipt['previousResources'] = check_previous(directory, docker)
        receipt['gateInputsSha256'] = record_inputs(directory)
        pg.start(receipt, statistics=True)
        receipt['readyAt'] = now().isoformat()
        private, config = pg.configuration(directory, 'integration_pg')
        env = dict(os.environ, PLAYGROUND_PRIVATE_CONFIG=str(private))
        program = 'Preview.ts' if preview else 'Demo.ts' if demo else 'Harness.ts'
        args = ['node', 'apps/playground-worker/tests/integration/' + program]
        if preview:
            # Share the terminal and Ctrl-C with the foreground preview. No finite timeout.
            env.pop('PLAYGROUND_DEADLINE', None)
            code = subprocess.run(args, cwd=root, env=env, timeout=None).returncode
            receipt['previewExit'] = code
            if code in (-2, -15, 130, 143):
                receipt.update(status='Stopped', reason='manual preview shutdown')
            elif code == 0:
                receipt['status'] = 'PASS'
        else:
            env['PLAYGROUND_DEADLINE'] = expiry
            recorded_gate(receipt, directory, 'integrated', args, env, config, 450)
            receipt['status'] = 'PASS'
    except KeyboardInterrupt:
        if preview:
            receipt.update(status='Stopped', reason='foreground preview interrupted by caller')
    except Exception as error:
        receipt['failureClass'] = type(error).__name__
    finally:
        pg.cleanup(receipt)
        receipt['finishedAt'] = now().isoformat()
        (directory / 'owned-resource-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
        print(json.dumps(receipt, indent=2))
    return receipt['status'] in ('PASS', 'Stopped')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--preview', action='store_true')
    modes.add_argument('--demo-test', action='store_true')
    options = parser.parse_args()
    raise SystemExit(0 if qualify(options.preview, options.demo_test) else 1)
