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
    def exercise(self, case):
        commands = []
        original_unlink = Path.unlink
        labels = {}
        docker = 'docker.exe' if case == 'wsl' else 'docker'
        success = case in ('success', 'wsl')

        def run(args, **kwargs):
            commands.append(args)
            if args[1:3] == ['rm', '--force']:
                if case == 'remove-timeout':
                    raise subprocess.TimeoutExpired(args, 30)
                if case == 'remove-exception':
                    raise OSError('synthetic')
                return subprocess.CompletedProcess(args, 1 if case == 'remove-failed' else 0, '', '')
            if args[1:] == ['inspect', '--format', '{{.Id}}', CID]:
                if case == 'inspect-exception':
                    raise OSError('synthetic')
                if case == 'inspect-failed':
                    return subprocess.CompletedProcess(args, 1, '', 'daemon unavailable')
                if case == 'still-present':
                    return subprocess.CompletedProcess(args, 0, '{}', '')
                return subprocess.CompletedProcess(args, 1, '', 'Error: No such object')
            raise AssertionError(args)

        def output(*args, **kwargs):
            commands.append(args)
            if args[1] == 'version':
                if case == 'wsl':
                    raise OSError('synthetic')
                return '28'
            if args[1] == 'create':
                self.assertEqual(args[0], docker)
                labels.update(args[i + 1].split('=', 1) for i, value in enumerate(args) if value == '--label')
                if case == 'wsl':
                    self.assertIn('POSTGRES_PASSWORD', kwargs['env']['WSLENV'].split(':'))
                return CID
            if args[1] == 'start':
                return CID
            if args[1] == 'inspect':
                if args[3] == '{{json .Config.Labels}}':
                    if case == 'foreign':
                        labels['owner'] = 'another-owner'
                    return json.dumps(labels)
                return json.dumps({'5432/tcp': [{'HostPort': '12345', 'HostIp': '127.0.0.1'}]})
            if args[0] == 'node':
                return '{}'
            raise AssertionError(args)

        def child(args, **kwargs):
            self.assertEqual(kwargs['timeout'], 300)
            if case == 'child-exception':
                raise subprocess.TimeoutExpired(args, 300)
            (Path(scratch) / 'native-host-test').mkdir()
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
                  patch.object(runner, 'wait_ready'),
                  patch.object(runner.OwnedProcesses, 'run', child),
                  patch.object(subprocess, 'run', run),
                  patch.object(Path, 'unlink', unlink),
                  contextlib.redirect_stdout(io.StringIO())):
                passed = runner.qualify('applicability', False)
            receipt = json.loads((Path(scratch) / 'owned-resource.json').read_text())
            self.assertEqual(receipt['status'], 'PASS' if success else 'FAIL')
            self.assertEqual(passed, success)
            self.assertEqual(receipt['docker'], docker)
            self.assertEqual([docker, 'rm', '--force', CID] in commands, case != 'foreign')
            self.assertIn([docker, 'inspect', '--format', '{{.Id}}', CID], commands)
            self.assertFalse(any('synthetic' in str(value) for value in receipt.values()))
            if case not in ('config-exception', 'config-remaining'):
                self.assertTrue(receipt['privateConfigRemoved'])

    def test_all_postconditions(self):
        for case in ('success', 'wsl', 'foreign', 'child-failed', 'child-exception', 'child-remains',
                     'remove-failed', 'still-present', 'inspect-failed', 'inspect-exception',
                     'config-remaining', 'config-exception', 'remove-exception', 'remove-timeout'):
            with self.subTest(case=case):
                self.exercise(case)


if __name__ == '__main__':
    unittest.main()
