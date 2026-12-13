"""One finite repair, correction or unlock qualification on Linux or WSL."""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import subprocess
import sys

import OwnedProcesses
import OwnedPostgres

profiles = {
    'repair': ('repair-continuation', 'UPVE-2151', 'combined-pg-workerd-browser', 'RepairCombined.ts'),
    'correction': ('synthetic-correction', 'UPVE-2200', 'synthetic-pg-workerd-browser', 'SyntheticCorrectionRuntime.ts'),
    'unlock': ('demo-unlock', 'UPVE-2187', 'demo-unlock', 'DemoUnlock.ts'),
}
parser = argparse.ArgumentParser()
parser.add_argument('suite', choices=profiles, nargs='?', default='repair')
suite = parser.parse_args().suite
folder, issue, label, program = profiles[suite]
unlock = suite == 'unlock'
output_variable = 'DEMO_UNLOCK_OUTPUT_DIRECTORY' if unlock else 'REPAIR_OUTPUT_DIRECTORY'

root = pathlib.Path(__file__).resolve().parents[4]
out = root / os.environ.get(output_variable, '.toolchain/' + folder)
out.mkdir(parents=True, exist_ok=True)
now = lambda: datetime.datetime.now(datetime.timezone.utc).isoformat()
deadline = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=10 if unlock else 60)).isoformat()
env = os.environ.copy()
# Process-local WSL interoperability transport; never change Docker context.
env['WSL_INTEROP'] = env.get('REPAIR_WSL_INTEROP', env.get('WSL_INTEROP', ''))
docker = OwnedPostgres.client()
receipt = {'startedAt': now(), 'deadline': deadline, 'imageReference': OwnedPostgres.image,
           'suite': suite, 'dockerClient': docker, 'wslInterop': env['WSL_INTEROP'], 'gates': [], 'status': 'FAIL'}
pg = OwnedPostgres.Database(docker, issue, deadline, user='qualification', database='effect_jobs_d6', env=env)
config = {'password': pg.password}

def call(args):
    return subprocess.run(args, cwd=root, env=env, capture_output=True, text=True, timeout=30)


def gate(label, args, timeout=600):
    start = now()
    paths = [path for folder in ['src', 'packages/playground-contracts/src',
             'apps/playground-worker/src', 'apps/playground/src', 'apps/website/src',
             'apps/playground-worker/tests/integration', 'apps/playground-worker/tests/repairs']
             for path in (root / folder).rglob('*') if path.is_file() and '__pycache__' not in path.parts]
    paths += [root / name for name in ['package.json', 'bun.lock', 'tsconfig.playground.json',
              'apps/playground-worker/tsconfig.json', 'apps/website/tsconfig.json',
              'vite.config.ts', 'tools/lint/oxlint.json', 'apps/playground-worker/package.json', 'apps/website/package.json']]
    paths += [out / name for name in ['RepairHistorical.mjs', 'LegacyPopulation.mjs', 'RepairPg.mjs',
              'BaselinePg.mjs', 'SyntheticCorrection.mjs', 'effect-jobs-0.1.0-alpha.1.tgz', 'artifacts.json']]
    paths += [root / 'apps/playground-worker/dist/native.json',
              root / 'apps/playground/dist/Client.js', root / 'apps/playground/dist/Jobs.css']
    inputs = {os.path.relpath(path, root): hashlib.sha256(path.read_bytes()).hexdigest()
              for path in paths if path.is_file()}
    row = {'label': label, 'start': start, 'inputs': inputs}
    try:
        OwnedProcesses.recorded(row, out, args, env, config, timeout,
                                max_chars=None if suite == 'repair' else 131072)
    finally:
        row['end'] = now()
        receipt['gates'].append(row)
        (out / 'resource-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(label + ': ' + str(row['exit']), flush=True)
    if row['exit'] != 0 and suite == 'correction':
        raise RuntimeError('correction prerequisite failed')

try:
    version = call([docker, 'info', '--format', '{{.ServerVersion}}'])
    version.check_returncode()
    receipt['dockerServer'] = version.stdout.strip()
    receipt['runtime'] = {name: call(args).stdout.strip() for name, args in {
        'node': ['node', '--version'], 'bun': ['bun', '--version'],
        'dockerClient': [docker, '--version']}.items()}
    receipt['stage'] = 'bounded readiness'
    pg.start(receipt)
    receipt['wslLoopbackReachable'] = receipt['hostTcpReady']
    (out / 'ownership.json').write_text(json.dumps({'container_id': pg.cid, 'image': receipt['imageId'],
        'labels': pg.labels, 'ports': receipt['ports'], 'deadline': deadline}, indent=2) + '\n')
    if not unlock:
        gate('affected-playground-types', ['bun', 'run', 'playground:check'])
    if suite == 'repair':
        gate('owned-warning-lint', ['node_modules/.bin/effect-tsgo', 'vp', 'lint', '--deny-warnings', 'apps/playground-worker/src/demo/Http.ts', 'apps/playground-worker/src/demo/RepairShowcase.ts', 'apps/playground-worker/src/persistence/SyntheticTenantBackfill.ts'])
    receipt['stage'] = 'qualification'
    private, config = pg.configuration(out, 'repair_integrated')
    cfg = str(private)
    receipt['privateInputHashes'] = {private.name: hashlib.sha256(private.read_bytes()).hexdigest()}
    env.update(D6_RESOURCE_DIRECTORY=str(out), PLAYGROUND_PRIVATE_CONFIG=cfg, PLAYGROUND_EVIDENCE_DIRECTORY=str(out))
    if not unlock:
        env['OPERATORS_PG_CONFIG_FILE'] = cfg
        if docker == 'docker.exe':
            adapter = out / 'bin'
            adapter.mkdir(exist_ok=True)
            (adapter / 'docker').write_text('#!/bin/sh\nexec docker.exe "$@"\n')
            (adapter / 'docker').chmod(0o700)
            env['PATH'] = str(adapter) + ':' + env['PATH']
    if suite == 'repair':
        env['EFFECT_JOBS_ARCHIVE'] = str(out / 'effect-jobs-0.1.0-alpha.1.tgz')
    if suite == 'repair' and env.get('REPAIR_PHASE') == 'supplementary':
        gate('historical-populated-pg', ['node', str(out / 'RepairHistorical.mjs')])
    elif suite == 'correction' or (suite == 'repair' and env.get('REPAIR_PHASE') != 'browser'):
        gate('app-pg', ['node', str(out / 'RepairPg.mjs')])
    gate(label, ['node', 'apps/playground-worker/tests/integration/' + program])
    if all(row['exit'] == 0 for row in receipt['gates']):
        receipt['status'] = 'PASS'
except Exception as error:
    receipt['failureClass'] = type(error).__name__
    receipt['failureStage'] = receipt.get('stage','resource creation')
    print('resource: ' + type(error).__name__, flush=True)
finally:
    pg.cleanup(receipt)
    receipt['privateFilesRemoved'] = receipt['privateConfigRemoved']
    receipt['finishedAt'] = now()
    (out / 'resource-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print('cleanup: ' + str(receipt.get('cleanup')), flush=True)
if receipt['status'] != 'PASS':
    sys.exit(1)
