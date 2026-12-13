"""Run one Linux browser/host qualification with an owned database and subreaped process tree."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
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
    'creation-time': (integration / 'CreationTime.ts', 'creation-time', 'UPVE-2486', 240),
    'demo-counter': (integration / 'DemoCounter.ts', 'demo-counter', 'UPVE-2111', 360),
    'native-host': (integration / 'NativeHostQualification.ts', 'react-qualification', 'UPVE-2010', 240),
    'operators': (integration / 'Operators.ts', 'operators-qualification', 'UPVE-2093', 900),
    'website': (root / 'apps/website/tests/ui/RealPg.ts', 'website-qualification', 'UPVE-2534', 360),
    'applicability': (root / 'apps/website/tests/ui/repair/Applicability.real.ts', 'task/real', 'UPVE-2382', 300),
}


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def output(*args, env=None, timeout=10):
    return subprocess.check_output(args, cwd=root, env=env, text=True, timeout=timeout).strip()


def write(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def browser_build(directory, suite):
    esbuild = output('node', '--input-type=module', '-e',
                     "import { createRequire } from 'node:module';"
                     "console.log(createRequire(process.argv[1]).resolve('esbuild/bin/esbuild'))",
                     str(root / 'apps/playground-worker/package.json'))
    entries = {'SchemaEntry': 'Migrations'}
    if suite == 'refresh':
        entries['RefreshSeed'] = 'RefreshSeed'
    if suite == 'operators':
        entries.update(OperatorProbe='OperatorProbe', NativeDrizzleOperators='NativeDrizzleOperators')
    paths = ['apps/playground/dist/Client.js', 'apps/playground/dist/Jobs.css',
             str(integration / 'SchemaEntry.ts')]
    for source, name in entries.items():
        bundle = directory / (name + '.mjs')
        subprocess.run([esbuild, integration / (source + '.ts'), '--bundle', '--platform=node', '--format=esm',
                        '--external:effect', '--external:effect/*', '--external:effect-jobs/*',
                        '--outfile=' + str(bundle)], cwd=root, check=True, capture_output=True, timeout=60)
        paths.append(str(bundle))
    native = json.loads(output('node', integration / 'NativeArtifacts.ts'))
    assets = Path(json.loads(Path(native['manifest']).read_text())['assets'])
    for path in ['Client.js', 'Jobs.css']:
        if digest(assets / path) != digest(root / 'apps/playground/dist' / path):
            raise RuntimeError('native assets differ from playground build')
    return {'files': {path: digest(root / path) for path in paths}, 'nativeBuild': native}


def recorded_gate(receipt, directory, label, args, env, config, timeout):
    log = directory / (label + '.log')
    cleanup = {}
    started = now()
    try:
        with log.open('w') as stream:
            code = OwnedProcesses.run(args, cwd=root, env=env, stdout=stream, stderr=stream,
                                      timeout=timeout, receipt=cleanup)
    finally:
        text = log.read_text(errors='replace')
        for key in ['password', 'encryptionKey', 'fingerprintKey', 'cursorKey']:
            text = text.replace(config[key], '[REDACTED]')
        log.write_text(text)
    receipt.setdefault('gates', []).append({
        'label': label, 'command': list(map(str, args)), 'exit': code,
        'startedAt': started.isoformat(), 'finishedAt': now().isoformat(),
        'processCleanup': cleanup, 'childProcessGroupAbsent': cleanup['absentVerified'],
        'logSha256': digest(log)})
    if code or not cleanup['absentVerified']:
        raise RuntimeError(label + ' failed')
    return code


def operator_inputs(directory):
    return {
        'head': output('git', 'rev-parse', 'HEAD'),
        'tree': output('git', 'rev-parse', 'HEAD^{tree}'),
        'inputs': {str(p.relative_to(root)): digest(p) for p in sorted(integration.glob('Operator*'))
                   if p.is_file()},
        'artifacts': {name: digest(directory / name) for name in
                      ['OperatorProbe.mjs', 'NativeDrizzleOperators.mjs', 'Migrations.mjs']}
    }


def docker_client():
    try:
        output('docker', 'version', '--format', '{{.Server.Version}}')
        return 'docker'
    except (OSError, subprocess.SubprocessError):
        return 'docker.exe'


def wait_ready(docker, cid, port):
    for _ in range(40):
        ready = subprocess.run([docker, 'exec', cid, 'pg_isready', '-h', '127.0.0.1',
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
    docker = receipt['docker']
    receipt['cleanup'] = {'exit': None, 'absentVerified': False}
    if cid:
        try:
            labels = json.loads(output(docker, 'inspect', '--format', '{{json .Config.Labels}}', cid))
            if (labels.get('owner') != owner or labels.get('task') != receipt['owner']
                    or labels.get('project') != '52ccc13e-4995-4a3f-be37-6f4cf6bebe3e'
                    or labels.get('deadline') != receipt['deadline']):
                raise RuntimeError('refusing foreign container removal')
            removed = subprocess.run([docker, 'rm', '--force', cid], capture_output=True, timeout=30)
            receipt['cleanup']['exit'] = removed.returncode
            if removed.returncode:
                errors.append('container-removal-failed')
        except Exception as error:
            receipt['cleanup']['removeFailed'] = True
            errors.append('container-removal-' + type(error).__name__)
        try:
            check = subprocess.run([docker, 'inspect', '--format', '{{.Id}}', cid],
                                   capture_output=True, text=True, timeout=10)
            absent = check.returncode != 0 and 'no such object' in check.stderr.lower()
            receipt['cleanup']['absentVerified'] = absent
            if not absent:
                errors.append('container-absence-unverified')
        except Exception as error:
            receipt['cleanup']['inspectFailed'] = True
            errors.append('container-inspect-' + type(error).__name__)
    try:
        if private is not None:
            private.unlink(missing_ok=True)
        receipt['privateConfigRemoved'] = private is None or not private.exists()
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
    private = None
    port = None
    docker = docker_client()
    build = suite in ('website', 'refresh', 'applicability', 'creation-time', 'operators')
    deadline = now() + datetime.timedelta(seconds=timeout + (360 if suite in ('operators', 'creation-time') else 120))
    receipt = {'owner': task, 'startedAt': now().isoformat(), 'deadline': deadline.isoformat(),
               'image': image, 'storage': 'tmpfs', 'docker': docker, 'status': 'FAIL'}
    try:
        if build:
            prior = set(directory.glob('native-host-*'))
            artifacts = browser_build(directory, suite)
            write(directory / 'artifact-hashes.json', artifacts)
        if suite == 'operators':
            receipt.update(operator_inputs(directory))

        password = secrets.token_hex(32)
        postgres = dict(os.environ, POSTGRES_USER='react_probe', POSTGRES_DB='react_probe',
                        POSTGRES_PASSWORD=password)
        if docker == 'docker.exe':
            postgres['WSLENV'] = ':'.join(filter(None, [postgres.get('WSLENV'), 'POSTGRES_USER',
                                                        'POSTGRES_DB', 'POSTGRES_PASSWORD']))
        cid = output(docker, 'create', '--label', 'task=' + task, '--label', 'owner=' + owner,
                     '--label', 'project=52ccc13e-4995-4a3f-be37-6f4cf6bebe3e',
                     '--label', 'deadline=' + receipt['deadline'], '--publish', '127.0.0.1::5432',
                     '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_USER', '-e', 'POSTGRES_DB',
                     '-e', 'POSTGRES_PASSWORD', image, timeout=30, env=postgres)
        if not re.fullmatch('[a-f0-9]{64}', cid):
            raise RuntimeError('expected full container ID')
        receipt['containerId'] = cid
        output(docker, 'start', cid, timeout=30)
        ports = json.loads(output(docker, 'inspect', '--format', '{{json .NetworkSettings.Ports}}', cid))
        receipt['ports'] = ports
        binding, = ports['5432/tcp']
        if set(ports) != {'5432/tcp'} or binding['HostIp'] != '127.0.0.1':
            raise RuntimeError('expected a loopback-only PG binding')
        port = int(binding['HostPort'])
        wait_ready(docker, cid, port)
        receipt['hostTcpReady'] = True
        cfg = {'user': 'react_probe', 'database': 'react_probe', 'password': password, 'port': port,
               'schema': 'operators_probe' if suite == 'operators' else 'react_probe',
               **{key: secrets.token_hex(32) for key in ['encryptionKey', 'fingerprintKey', 'cursorKey']}}
        candidate = directory / ('private-' + secrets.token_hex(8) + '.json')
        with os.fdopen(os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
            private = candidate
            json.dump(cfg, stream)
        receipt.update(privateConfigSha256=digest(private), scriptSha256=digest(entry),
                       runnerSha256=digest(Path(__file__)))

        env = dict(os.environ, PLAYGROUND_PRIVATE_CONFIG=str(private), PLAYGROUND_EVIDENCE_DIRECTORY=str(directory))
        if build:
            env['PLAYGROUND_MIGRATIONS_MODULE'] = str(directory / 'Migrations.mjs')
        if suite == 'operators':
            env['OPERATORS_PG_CONFIG_FILE'] = str(private)
            for runtime in ['node', 'bun']:
                # The config pins the same pg.Pool constructor as the transaction fixture.
                recorded_gate(receipt, directory, runtime + '-library-pg',
                              [runtime, 'node_modules/vitest/vitest.mjs', 'run', '--config',
                               'tests/postgresql/vitest.config.ts', 'tests/postgresql/operators'], env, cfg, 120)
        receipt['processCleanup'] = {}
        args = ['node', entry]
        if combined_private:
            args.append('--combined-private')
        if suite == 'creation-time':
            env['CREATION_TIME_PRIVATE_CONFIG'] = str(private)
            recorded_gate(receipt, directory, 'postgresql',
                          ['node', 'node_modules/vitest/vitest.mjs', 'run', '--config',
                           'tests/postgresql/vitest.config.ts', 'tests/postgresql/CreationTime.test.ts'], env, cfg, timeout)
        if suite in ('creation-time', 'demo-counter'):
            label = 'browser' if suite == 'creation-time' else suite
            receipt['exit'] = recorded_gate(receipt, directory, label, args, env, cfg, timeout)
            receipt['processCleanup'] = receipt['gates'][-1]['processCleanup']
        else:
            with (directory / ('run.log' if suite == 'applicability' else 'runtime.log')).open('w') as log:
                receipt['exit'] = OwnedProcesses.run(args, cwd=root, env=env, stdout=log, stderr=log,
                                                     timeout=timeout, receipt=receipt['processCleanup'])
        if build:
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
        receipt['executionFailed'] = True
        receipt['failureClass'] = type(error).__name__
    finally:
        cleanup(receipt, private, owner)
        if suite == 'demo-counter' and port and receipt['cleanup']['absentVerified']:
            with socket.socket() as probe:
                probe.settimeout(1)
                receipt['portClosed'] = probe.connect_ex(('127.0.0.1', port)) != 0
                if not receipt['portClosed']:
                    receipt['status'] = 'FAIL'
        receipt['finishedAt'] = now().isoformat()
        write(directory / ('owned-resource.json' if suite == 'applicability' else 'resource-receipt.json'), receipt)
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
