"""Run one Linux browser/host qualification with an owned database and subreaped process tree."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess

import OwnedProcesses
import OwnedPostgres


root = Path(__file__).resolve().parents[4]
integration = Path(__file__).resolve().parent
programs = {
    'react': (integration / 'React.ts', 'react-qualification', 'UPVE-2010', 240),
    'refresh': (integration / 'RefreshRuntime.ts', 'refresh-qualification', 'UPVE-2077', 240),
    'creation-time': (integration / 'CreationTime.ts', 'creation-time', 'UPVE-2486', 240),
    'demo-counter': (integration / 'DemoCounter.ts', 'demo-counter', 'UPVE-2111', 360),
    'native-host': (integration / 'NativeHostQualification.ts', 'react-qualification', 'UPVE-2010', 240),
    'operators': (integration / 'Operators.ts', 'operators-qualification', 'UPVE-2093', 900),
    'actionable': (integration / 'Actionable.ts', 'actionable', 'UPVE-2111', 900),
    'live': (integration / 'RepairCombined.ts', 'qualification/backend/runtime', 'UPVE-2533', 360),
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
    if suite == 'actionable':
        entries['ActionableProbe'] = 'ActionableProbe'
    if suite == 'live':
        entries['RepairPg'] = 'RepairPg'
    paths = ['apps/playground/dist/Client.js', 'apps/playground/dist/Jobs.css',
             str(integration / 'SchemaEntry.ts')]
    for source, name in entries.items():
        bundle = directory / (name + '.mjs')
        subprocess.run([esbuild, integration / (source + '.ts'), '--bundle', '--platform=node', '--format=esm',
                        '--external:effect', '--external:effect/*', '--external:effect-jobs/*', '--external:pg',
                        '--outfile=' + str(bundle)], cwd=root, check=True, capture_output=True, timeout=60)
        paths.append(str(bundle))
    native = json.loads(output('node', integration / 'NativeArtifacts.ts'))
    assets = Path(json.loads(Path(native['manifest']).read_text())['assets'])
    for path in ['Client.js', 'Jobs.css']:
        if digest(assets / path) != digest(root / 'apps/playground/dist' / path):
            raise RuntimeError('native assets differ from playground build')
    return {'files': {path: digest(root / path) for path in paths}, 'nativeBuild': native}


def recorded_gate(receipt, directory, label, args, env, config, timeout):
    row = {'label': label, 'startedAt': now().isoformat()}
    receipt.setdefault('gates', []).append(row)
    try:
        code = OwnedProcesses.recorded(row, directory, args, env, config, timeout)
        if code != 0:
            raise RuntimeError(label + ' failed')
        return code
    finally:
        row['finishedAt'] = now().isoformat()


def probe_inputs(directory, suite):
    actionable = suite == 'actionable'
    prefix = 'Actionable' if actionable else 'Operator'
    probes = ['ActionableProbe.mjs'] if actionable else ['OperatorProbe.mjs', 'NativeDrizzleOperators.mjs']
    inputs = {
        'head': output('git', 'rev-parse', 'HEAD'),
        'tree': output('git', 'rev-parse', 'HEAD^{tree}'),
        'inputs': {str(p.relative_to(root)): digest(p) for p in sorted(integration.glob(prefix + '*'))
                   if p.is_file()},
        'artifacts': {name: digest(directory / name) for name in [*probes, 'Migrations.mjs']}
    }
    if actionable:
        paths = output('git', 'ls-files', '-co', '--exclude-standard', 'src', 'apps',
                       'packages/playground-contracts', 'package.json', 'bun.lock', 'tsconfig.playground.json')
        inputs['sourceInputs'] = {p: digest(root / p) for p in paths.splitlines() if (root / p).is_file()}
        inputs['tools'] = {tool: output(tool, '--version') for tool in ['node', 'bun']}
    return inputs


def qualify(suite, combined_private):
    entry, default, task, timeout = programs[suite]
    directory = root / os.environ.get('PLAYGROUND_EVIDENCE_DIRECTORY', '.toolchain/' + default)
    directory.mkdir(parents=True, exist_ok=True)
    if suite == 'actionable' and (directory / 'resource-receipt.json').exists():
        archive = directory / ('attempt-' + now().strftime('%Y%m%dT%H%M%S%f'))
        archive.mkdir()
        for name in ['resource-receipt.json', 'runtime.log', 'actionable-results.json', 'artifact-hashes.json',
                     'build-receipt.json', 'probe-build.log', 'private-actionable.png', 'private-reset.png',
                     'private-over-threshold.png']:
            path = directory / name
            if path.is_file() and not path.is_symlink():
                shutil.copy2(path, archive)
    docker = OwnedPostgres.client()
    build = suite in ('website', 'refresh', 'applicability', 'creation-time', 'operators', 'actionable', 'live')
    budget = {'operators': 360, 'creation-time': 360, 'live': 2 * timeout + 120}
    deadline = now() + datetime.timedelta(seconds=timeout + budget.get(suite, 120))
    receipt = {'owner': task, 'startedAt': now().isoformat(), 'deadline': deadline.isoformat(),
               'image': OwnedPostgres.image, 'storage': 'tmpfs', 'docker': docker, 'status': 'FAIL'}
    pg = OwnedPostgres.Database(docker, task, receipt['deadline'])
    try:
        if build:
            prior = set(directory.glob('native-host-*'))
            artifacts = browser_build(directory, suite)
            write(directory / 'artifact-hashes.json', artifacts)
        if suite in ('operators', 'actionable'):
            receipt.update(probe_inputs(directory, suite))

        pg.start(receipt, statistics=suite == 'live')
        schema = 'operators_probe' if suite in ('operators', 'actionable') else 'react_probe'
        private, cfg = pg.configuration(directory, schema)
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
        if suite == 'live':
            env['D6_RESOURCE_DIRECTORY'] = str(directory)
            receipt['hosted'] = 'NotTested'
            if not env.get('QUALIFICATION_BROWSER_ONLY'):
                recorded_gate(receipt, directory, 'real-pg', ['node', directory / 'RepairPg.mjs'], env, cfg, timeout)
                recorded_gate(receipt, directory, 'live-qualification',
                              ['node', integration / 'LiveQualification.ts'], env, cfg, timeout)
            cfg['schema'] = 'worker_demo_task'
            private.write_text(json.dumps(cfg))
            receipt['browserConfigSha256'] = digest(private)
        label = {'creation-time': 'browser', 'demo-counter': suite, 'applicability': 'run',
                 'live': 'real-browser'}.get(suite, 'runtime')
        receipt['exit'] = recorded_gate(receipt, directory, label, args, env, cfg, timeout)
        receipt['processCleanup'] = receipt['gates'][-1]['processCleanup']
        receipt['childProcessGroupAbsent'] = receipt['processCleanup']['absentVerified']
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
        pg.cleanup(receipt)
        if suite == 'demo-counter' and pg.port and receipt['cleanup']['absentVerified']:
            with socket.socket() as probe:
                probe.settimeout(1)
                receipt['portClosed'] = probe.connect_ex(('127.0.0.1', pg.port)) != 0
                if not receipt['portClosed']:
                    receipt['status'] = 'FAIL'
        receipt['finishedAt'] = now().isoformat()
        reports = {'applicability': 'owned-resource.json', 'live': 'runtime-resource.json'}
        write(directory / reports.get(suite, 'resource-receipt.json'), receipt)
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
