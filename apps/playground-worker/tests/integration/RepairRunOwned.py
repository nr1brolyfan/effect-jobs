"""One finite repair, correction or unlock qualification on Linux or WSL."""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time

import OwnedProcesses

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
docker = env.get('DOCKER_BIN', 'docker' if shutil.which('docker') else 'docker.exe')
image = 'postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea'
receipt = {'startedAt': now(), 'deadline': deadline, 'imageReference': image,
           'suite': suite, 'dockerClient': docker, 'wslInterop': env['WSL_INTEROP'], 'gates': [], 'status': 'FAIL'}
cid = None
private = []
secret_values = []

def call(args, timeout=30, extra=None):
    return subprocess.run(args, cwd=root, env={**env, **(extra or {})},
                          capture_output=True, text=True, timeout=timeout)

def redact(text):
    for secret in secret_values:
        text = text.replace(secret, '[REDACTED]')
    return text if suite == 'repair' else text[:131072]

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
    paths += [root / 'apps/playground-worker/dist/Worker.js',
              root / 'apps/playground/dist/Client.js', root / 'apps/playground/dist/Jobs.css']
    inputs = {os.path.relpath(path, root): hashlib.sha256(path.read_bytes()).hexdigest()
              for path in paths if path.is_file()}
    processes = {}
    row = {'label': label, 'command': args, 'start': start, 'inputs': inputs,
           'processCleanup': processes, 'exit': 'failed'}
    try:
        with tempfile.TemporaryFile(mode='w+', dir=out) as log:
            row['exit'] = OwnedProcesses.run(args, cwd=root, env=env, stdout=log, stderr=log,
                                              timeout=timeout, receipt=processes)
            log.seek(0)
            text = redact(log.read())
        (out / (label + '.log')).write_text(text)
        row['logSha256'] = hashlib.sha256(text.encode()).hexdigest()
    except subprocess.TimeoutExpired:
        row['exit'] = 'timeout'
    finally:
        row['end'] = now()
        receipt['gates'].append(row)
        (out / 'resource-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(label + ': ' + str(row['exit']), flush=True)
    if row['exit'] != 0 and suite == 'correction':
        raise RuntimeError('correction prerequisite failed')

def write_private(name, content):
    path = out / name
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    private.append(path)
    with os.fdopen(fd, 'w') as stream:
        stream.write(content)
    receipt.setdefault('privateInputHashes', {})[name] = hashlib.sha256(content.encode()).hexdigest()
    return str(path)

try:
    version = call([docker, 'info', '--format', '{{.ServerVersion}}'])
    version.check_returncode()
    receipt['dockerServer'] = version.stdout.strip()
    receipt['runtime'] = {name: call(args).stdout.strip() for name, args in {
        'node': ['node', '--version'], 'bun': ['bun', '--version'],
        'dockerClient': [docker, '--version']}.items()}
    password = secrets.token_hex(32)
    secret_values.append(password)
    pg = {'POSTGRES_USER': 'qualification', 'POSTGRES_DB': 'effect_jobs_d6', 'POSTGRES_PASSWORD': password}
    labels = {'project': '52ccc13e-4995-4a3f-be37-6f4cf6bebe3e', 'issue': issue,
              'owner': secrets.token_hex(16), 'deadline': deadline}
    args = [docker, 'create', '--name', issue.lower() + '-' + suite + '-' + secrets.token_hex(6),
            '--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data:rw']
    for key, value in labels.items():
        args += ['--label', key + '=' + value]
    credential_file = write_private('docker.env', ''.join(k + '=' + v + '\n' for k, v in pg.items()))
    if docker == 'docker.exe':
        translated = call(['wslpath', '-w', credential_file])
        translated.check_returncode()
        credential_file = translated.stdout.strip()
    created = call(args + ['--env-file', credential_file, image], 120)
    created.check_returncode()
    cid = created.stdout.strip()
    receipt['containerId'] = cid
    call([docker, 'start', cid]).check_returncode()
    if not unlock:
        gate('affected-playground-types', ['bun', 'run', 'playground:check'])

    inspected = call([docker, 'inspect', '--format', '{{json .}}', cid])
    receipt['inspect'] = {'exit': inspected.returncode, 'stdoutBytes': len(inspected.stdout), 'stderr': redact(inspected.stderr)}
    inspected.check_returncode()
    actual = json.loads(inspected.stdout)
    ports = actual['NetworkSettings']['Ports']
    binding, = ports['5432/tcp']
    if actual['Id'] != cid or binding['HostIp'] != '127.0.0.1' or any(
            actual['Config']['Labels'].get(key) != value for key, value in labels.items()):
        raise RuntimeError('unexpected resource identity or port')
    receipt['imageId'] = actual['Image']
    receipt['ports'] = ports
    (out / 'ownership.json').write_text(json.dumps({'container_id': cid, 'image': actual['Image'],
        'labels': labels, 'ports': ports, 'deadline': deadline}, indent=2) + '\n')
    if not unlock:
        write_private('postgres.env', ''.join(k + '=' + v + '\n' for k, v in pg.items()))
    receipt['stage'] = 'bounded readiness'
    if suite == 'repair':
        gate('owned-warning-lint', ['node_modules/.bin/effect-tsgo', 'vp', 'lint', '--deny-warnings', 'apps/playground-worker/src/demo/Http.ts', 'apps/playground-worker/src/demo/RepairShowcase.ts', 'apps/playground-worker/src/persistence/SyntheticTenantBackfill.ts'])
    ready = call([docker, 'exec', cid, 'sh', '-c',
                  'for n in $(seq 20); do pg_isready -h 127.0.0.1 -t 1 -U qualification -d effect_jobs_d6 && exit 0; sleep 0.5; done; exit 1'], 20)
    receipt['readiness'] = {'exit': ready.returncode, 'response': ready.stdout.strip()}
    if ready.returncode != 0:
        state = call([docker,'inspect','--format','{{json .State}}',cid])
        receipt['readinessState'] = json.loads(state.stdout)
        logs = call([docker,'logs','--tail','30',cid])
        (out/'postgres-startup.log').write_text(redact(logs.stdout + logs.stderr))
        raise RuntimeError('bounded PG readiness failed')
    receipt['stage'] = 'loopback probe'
    port = int(ports['5432/tcp'][0]['HostPort'])
    ready_by = time.monotonic() + 10
    while True:
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                break
        except OSError:
            if time.monotonic() >= ready_by:
                raise
            time.sleep(.25)
    receipt['wslLoopbackReachable'] = True
    config = {'host': '127.0.0.1', 'port': port, 'user': pg['POSTGRES_USER'],
              'password': password, 'database': pg['POSTGRES_DB'], 'schema': 'repair_integrated'}
    for key in ['encryptionKey', 'fingerprintKey', 'cursorKey']:
        config[key] = secrets.token_hex(32)
        secret_values.append(config[key])
    cfg = write_private('config.json', json.dumps(config))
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
    errors = []
    if cid:
        receipt['cleanup'] = {}
        try:
            owned = call([docker, 'inspect', '--format', '{{json .Config.Labels}}', cid])
            owned.check_returncode()
            if json.loads(owned.stdout).get('owner') != labels['owner']:
                raise RuntimeError('refusing foreign removal')
            removed = call([docker, 'rm', '--force', cid])
            receipt['cleanup'].update(exit=removed.returncode, removedId=removed.stdout.strip())
            removed.check_returncode()
        except Exception as error:
            errors.append('container-removal-' + type(error).__name__)
        try:
            absent = call([docker, 'inspect', '--format', '{{.Id}}', cid])
            verified = absent.returncode != 0 and any(message in absent.stderr.lower() for message in
                                                       ['no such object', 'no such container'])
            receipt['cleanup'].update(inspectExit=absent.returncode, absentVerified=verified)
            if not verified:
                errors.append('absence-unverified')
        except Exception as error:
            errors.append('container-inspection-' + type(error).__name__)
    for path in private:
        try:
            path.unlink(missing_ok=True)
        except OSError as error:
            errors.append('private-file-' + type(error).__name__)
    receipt['privateFilesRemoved'] = all(not path.exists() for path in private)
    receipt['cleanupErrors'] = errors
    if errors or not receipt['privateFilesRemoved']:
        receipt['status'] = 'FAIL'
    receipt['finishedAt'] = now()
    (out / 'resource-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print('cleanup: ' + str(receipt.get('cleanup')), flush=True)
if receipt['status'] != 'PASS':
    sys.exit(1)
