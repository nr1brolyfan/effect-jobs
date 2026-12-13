"""Isolated cleanup contract tests: no Docker, process, or private environment access."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import BrowserRunOwned as runner


CID = '1' * 64


class CleanupContract(unittest.TestCase):
    def exercise(self, case, suite='applicability'):
        commands = []
        gates = []
        original_unlink = Path.unlink
        labels = {}
        docker = 'docker.exe' if case == 'wsl' else 'docker'
        success = case in ('success', 'wsl')

        def run(args, **kwargs):
            commands.append(args)
            if args[1] == 'version':
                if case == 'wsl':
                    raise OSError('synthetic')
                return subprocess.CompletedProcess(args, 0)
            if args[1] == 'exec':
                return subprocess.CompletedProcess(args, 0)
            if args[1:3] == ['rm', '--force']:
                if case == 'remove-timeout':
                    raise subprocess.TimeoutExpired(args, 30)
                if case == 'remove-exception':
                    raise OSError('synthetic')
                return subprocess.CompletedProcess(args, 1 if case in ('remove-failed', 'remove-present') else 0, '', '')
            if args[1:] == ['inspect', '--format', '{{.Id}}', CID]:
                if case == 'inspect-exception':
                    raise OSError('synthetic')
                if case == 'inspect-failed':
                    return subprocess.CompletedProcess(args, 1, '', 'daemon unavailable')
                if case in ('still-present', 'remove-present'):
                    return subprocess.CompletedProcess(args, 0, '{}', '')
                return subprocess.CompletedProcess(args, 1, '', 'Error: No such object')
            raise AssertionError(args)

        def output(*args, **kwargs):
            commands.append(args)
            if args[1] == 'create':
                self.assertEqual(args[0], docker)
                labels.update(args[i + 1].split('=', 1) for i, value in enumerate(args) if value == '--label')
                if case == 'wsl':
                    self.assertIn('POSTGRES_PASSWORD', kwargs['env']['WSLENV'].split(':'))
                return CID
            if args[1] == 'start':
                return CID
            if args[1] == 'inspect':
                if case == 'foreign':
                    labels['owner'] = 'another-owner'
                return json.dumps({'id': '2' * 64 if case == 'other-id' else CID,
                                   'image': 'other' if case == 'other-image' else runner.OwnedPostgres.image,
                                   'labels': labels, 'imageId': 'owned',
                                   'ports': {'5432/tcp': [{'HostPort': '12345',
                                             'HostIp': '0.0.0.0' if case == 'external' else '127.0.0.1'}]}})
            if args[0] == 'node':
                return '{}'
            raise AssertionError(args)

        def child(args, **kwargs):
            self.assertEqual(kwargs['timeout'], 360 if suite == 'live' else 300)
            gates.append(args[1].name)
            cfg = json.loads(Path(kwargs['env']['PLAYGROUND_PRIVATE_CONFIG']).read_text())
            if case == 'cleanup-error':
                raise runner.OwnedProcesses.ResourceCleanupError('synthetic')
            if case == 'leak':
                kwargs['stdout'].write(cfg['password'])
            if case == 'child-exception':
                kwargs['stdout'].write(cfg['encryptionKey'])
                raise subprocess.TimeoutExpired(args, 300)
            (Path(scratch) / 'native-host-test').mkdir(exist_ok=True)
            kwargs['receipt']['absentVerified'] = case != 'child-remains'
            return 1 if case == 'child-failed' else 0

        def unlink(path, *args, **kwargs):
            if path.name.startswith('private-'):
                if case == 'config-exception':
                    raise OSError('synthetic')
                if case == 'config-remaining':
                    return None
            return original_unlink(path, *args, **kwargs)

        with tempfile.TemporaryDirectory(prefix='effect-jobs-cleanup-') as scratch:
            with (patch.object(os, 'environ', {'PLAYGROUND_EVIDENCE_DIRECTORY': scratch}),
                  patch.object(runner, 'output', output),
                  patch.object(runner, 'browser_build', return_value={}),
                  patch.object(subprocess, 'check_output', lambda args, **kw: output(*args, **kw)),
                  patch('socket.socket') as socket,
                  patch.object(runner.OwnedProcesses, 'run', child),
                  patch.object(subprocess, 'run', run),
                  patch.object(Path, 'unlink', unlink),
                  contextlib.redirect_stdout(io.StringIO())):
                socket.return_value.__enter__.return_value.connect_ex.return_value = 0
                passed = runner.qualify(suite, False)
            report = 'runtime-resource.json' if suite == 'live' else 'owned-resource.json'
            receipt = json.loads((Path(scratch) / report).read_text())
            if suite == 'live' and case not in ('cleanup-error', 'child-exception', 'leak'):
                self.assertEqual(gates, ['RepairPg.mjs', 'LiveQualification.ts', 'RepairCombined.ts'])
            if case == 'leak':
                self.assertEqual((Path(scratch) / 'real-pg.log').read_text(), '[REDACTED]')
            if case in ('child-exception', 'cleanup-error'):
                self.assertEqual(receipt['failureClass'], 'TimeoutExpired' if case == 'child-exception'
                                 else 'ResourceCleanupError')
            if case == 'child-exception':
                gate, = receipt['gates']
                self.assertEqual(gate['exit'], 'timeout')
                self.assertEqual((Path(scratch) / (gate['label'] + '.log')).read_text(), '[REDACTED]')
            self.assertEqual(receipt['status'], 'PASS' if success else 'FAIL')
            self.assertEqual(passed, success)
            self.assertEqual(receipt['docker'], docker)
            self.assertEqual([docker, 'rm', '--force', CID] in commands,
                             case not in ('foreign', 'other-id', 'other-image'))
            if case in ('external', 'foreign', 'other-id', 'other-image'):
                self.assertEqual(gates, [])
            self.assertIn([docker, 'inspect', '--format', '{{.Id}}', CID], commands)
            self.assertFalse(any('synthetic' in str(value) for value in receipt.values()))
            if case not in ('config-exception', 'config-remaining'):
                self.assertTrue(receipt['privateConfigRemoved'])

    def test_all_postconditions(self):
        for case in ('success', 'wsl', 'foreign', 'other-id', 'other-image', 'external',
                     'child-failed', 'child-exception', 'child-remains',
                     'remove-failed', 'still-present', 'inspect-failed', 'inspect-exception',
                     'config-remaining', 'config-exception', 'remove-exception', 'remove-timeout'):
            with self.subTest(case=case):
                self.exercise(case)

    def test_live_cleanup(self):
        for case in ('success', 'remove-present', 'remove-failed', 'inspect-failed', 'remove-exception',
                     'inspect-exception', 'config-exception', 'child-exception', 'cleanup-error', 'leak'):
            with self.subTest(case=case):
                self.exercise(case, 'live')


if __name__ == '__main__':
    unittest.main()
