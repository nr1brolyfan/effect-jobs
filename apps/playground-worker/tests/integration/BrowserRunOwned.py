"""Run one Linux browser/host qualification with an owned database and subreaped process tree."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import time

import OwnedProcesses


root = Path(__file__).resolve().parents[4]
integration = Path(__file__).resolve().parent
image = 'postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea'
programs = {
    'react': (integration / 'React.ts', 'react-qualification', 'UPVE-2010', 240),
    'refresh': (integration / 'RefreshRuntime.ts', 'refresh-qualification', 'UPVE-2077', 240),
    'native-host': (integration / 'NativeHostQualification.ts', 'react-qualification', 'UPVE-2010', 240),
    'operators': (integration / 'Operators.mjs', 'operators-qualification', 'UPVE-2093', 900),
    'website': (root / 'apps/website/tests/ui/RealPg.ts', 'website-qualification', 'UPVE-2534', 360),
}


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def output(*args, env=None, timeout=10):
    return subprocess.check_output(args, cwd=root, env=env, text=True, timeout=timeout).strip()


def write(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def browser_build(directory, refresh):
    esbuild = output('node', '--input-type=module', '-e',
                     "import { createRequire } from 'node:module';"
                     "console.log(createRequire(process.argv[1]).resolve('esbuild/bin/esbuild'))",
                     str(root / 'apps/playground-worker/package.json'))
    entries = {'SchemaEntry': 'Migrations'}
    if refresh:
        entries['RefreshSeed'] = 'RefreshSeed'
    paths = ['apps/playground/dist/Client.js', 'apps/playground/dist/Jobs.css']
    for source, name in entries.items():
        bundle = directory / (name + '.mjs')
        subprocess.run([esbuild, integration / (source + '.ts'), '--bundle', '--platform=node', '--format=esm',
                        '--external:effect', '--external:effect/*', '--external:effect-jobs/*',
                        '--outfile=' + str(bundle)], cwd=root, check=True, capture_output=True, timeout=60)
        paths.append(str(bundle))
    return {'files': {path: digest(root / path) for path in paths},
            'nativeBuild': json.loads(output('node', integration / 'NativeArtifacts.ts'))}


def operator_inputs(directory):
    return {
        'head': output('git', 'rev-parse', 'HEAD'),
        'tree': output('git', 'rev-parse', 'HEAD^{tree}'),
        'inputs': {str(p.relative_to(root)): digest(p) for p in sorted(integration.glob('Operator*'))
                   if p.is_file()},
        'artifacts': {name: digest(directory / name) for name in
                      ['OperatorProbe.mjs', 'NativeDrizzleOperators.mjs', 'Migrations.mjs']}
    }


def wait_ready(cid, port):
    for _ in range(40):
        ready = subprocess.run(['docker', 'exec', cid, 'pg_isready', '-h', '127.0.0.1',
                                '-U', 'react_probe', '-d', 'react_probe'], capture_output=True, timeout=5)
        if ready.returncode == 0:
            with socket.socket() as probe:
                probe.settimeout(1)
                if probe.connect_ex(('127.0.0.1', port)) == 0:
                    return
        time.sleep(.25)
    raise RuntimeError('bounded PG readiness failed')


def cleanup(receipt, private, owner):
    errors = []
    cid = receipt.get('containerId')
    if cid:
        try:
            labels = json.loads(output('docker', 'inspect', '--format', '{{json .Config.Labels}}', cid))
            if labels.get('owner') != owner or labels.get('task') != receipt['owner']:
                raise RuntimeError('refusing foreign container removal')
            removed = subprocess.run(['docker', 'rm', '--force', cid], capture_output=True, timeout=30)
            receipt['cleanup'] = {'exit': removed.returncode}
            if removed.returncode:
                errors.append('container-removal-failed')
        except Exception as error:
            errors.append('container-removal-' + type(error).__name__)
        try:
            check = subprocess.run(['docker', 'inspect', '--format', '{{.Id}}', cid],
                                   capture_output=True, text=True, timeout=10)
            absent = check.returncode != 0 and 'no such object' in check.stderr.lower()
            receipt.setdefault('cleanup', {})['absentVerified'] = absent
            if not absent:
                errors.append('container-absence-unverified')
        except Exception as error:
            errors.append('container-inspect-' + type(error).__name__)
    try:
        private.unlink(missing_ok=True)
        receipt['privateConfigRemoved'] = not private.exists()
        if not receipt['privateConfigRemoved']:
            errors.append('private-config-remains')
    except Exception as error:
        receipt['privateConfigRemoved'] = False
        errors.append('private-config-' + type(error).__name__)
    receipt['cleanupErrors'] = errors
    if errors:
        receipt['status'] = 'FAIL'


def qualify(suite, combined_private):
    entry, default, task, timeout = programs[suite]
    directory = root / os.environ.get('PLAYGROUND_EVIDENCE_DIRECTORY', '.toolchain/' + default)
    directory.mkdir(parents=True, exist_ok=True)
    owner = secrets.token_hex(16)
    private = directory / ('private-' + secrets.token_hex(8) + '.json')
    deadline = now() + datetime.timedelta(seconds=timeout + (360 if suite == 'operators' else 120))
    receipt = {'owner': task, 'startedAt': now().isoformat(), 'deadline': deadline.isoformat(),
               'image': image, 'storage': 'tmpfs', 'status': 'FAIL'}
    try:
        if suite in ('website', 'refresh'):
            prior = set(directory.glob('native-host-*'))
            artifacts = browser_build(directory, suite == 'refresh')
            write(directory / 'artifact-hashes.json', artifacts)
        elif suite == 'operators':
            receipt.update(operator_inputs(directory))

        password = secrets.token_hex(32)
        cid = output('docker', 'create', '--label', 'task=' + task, '--label', 'owner=' + owner,
                     '--label', 'project=52ccc13e-4995-4a3f-be37-6f4cf6bebe3e',
                     '--label', 'deadline=' + receipt['deadline'], '--publish', '127.0.0.1::5432',
                     '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_USER', '-e', 'POSTGRES_DB',
                     '-e', 'POSTGRES_PASSWORD', image, timeout=30,
                     env=dict(os.environ, POSTGRES_USER='react_probe', POSTGRES_DB='react_probe',
                              POSTGRES_PASSWORD=password))
        receipt['containerId'] = cid
        output('docker', 'start', cid, timeout=30)
        ports = json.loads(output('docker', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', cid))
        receipt['ports'] = ports
        binding, = ports['5432/tcp']
        if binding['HostIp'] != '127.0.0.1':
            raise RuntimeError('expected a loopback-only PG binding')
        port = int(binding['HostPort'])
        wait_ready(cid, port)
        receipt['hostTcpReady'] = True
        cfg = {'user': 'react_probe', 'database': 'react_probe', 'password': password, 'port': port,
               'schema': 'operators_probe' if suite == 'operators' else 'react_probe',
               **{key: secrets.token_hex(32) for key in ['encryptionKey', 'fingerprintKey', 'cursorKey']}}
        with os.fdopen(os.open(private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
            json.dump(cfg, stream)
        receipt.update(privateConfigSha256=digest(private), scriptSha256=digest(entry),
                       runnerSha256=digest(Path(__file__)))

        env = dict(os.environ, PLAYGROUND_PRIVATE_CONFIG=str(private), PLAYGROUND_EVIDENCE_DIRECTORY=str(directory))
        if suite == 'operators':
            env['OPERATORS_PG_CONFIG_FILE'] = str(private)
            for runtime in ['node', 'bun']:
                with (directory / (runtime + '-library-pg.log')).open('w') as log:
                    # The config pins the same pg.Pool constructor as the transaction fixture.
                    subprocess.run([runtime, 'node_modules/vitest/vitest.mjs', 'run', '--config',
                                    'tests/postgresql/vitest.config.ts', 'tests/postgresql/operators'],
                                   cwd=root, env=env, stdout=log, stderr=log, timeout=120, check=True)
        receipt['processCleanup'] = {}
        args = ['node', entry]
        if combined_private:
            args.append('--combined-private')
        with (directory / 'runtime.log').open('w') as log:
            receipt['exit'] = OwnedProcesses.run(args, cwd=root, env=env, stdout=log, stderr=log,
                                                 timeout=timeout, receipt=receipt['processCleanup'])
        if suite in ('website', 'refresh'):
            hosts = sorted(set(directory.glob('native-host-*')) - prior)
            if not hosts:
                raise RuntimeError('expected actual executed native host provenance')
            artifacts['executedNativeHosts'] = [
                json.loads(output('node', integration / 'NativeArtifacts.ts', '--host', host)) for host in hosts
            ]
            write(directory / 'artifact-hashes.json', artifacts)
        if receipt['exit'] == 0 and receipt['processCleanup']['absentVerified']:
            receipt['status'] = 'PASS'
    except Exception as error:
        receipt['failureClass'] = type(error).__name__
    finally:
        cleanup(receipt, private, owner)
        receipt['finishedAt'] = now().isoformat()
        write(directory / 'resource-receipt.json', receipt)
        print(json.dumps(receipt, indent=2))
    return receipt['status'] == 'PASS'


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('suite', choices=programs)
    parser.add_argument('--combined-private', action='store_true')
    options = parser.parse_args()
    if options.combined_private and options.suite != 'native-host':
        parser.error('--combined-private requires native-host')
    raise SystemExit(0 if qualify(options.suite, options.combined_private) else 1)
