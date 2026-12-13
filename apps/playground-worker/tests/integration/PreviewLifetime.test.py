"""Native-boundary regression tests; no Docker or real database is touched."""
import contextlib
import datetime
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import OwnedProcesses
import OwnedPostgres
import RunOwned


class PreviewLifetime(unittest.TestCase):
    def execute_owner(self, preview, deadline, node_exit=0, native_unavailable=False):
        calls = []
        labels = {}
        cid = 'a' * 64

        def output(args, **kwargs):
            calls.append((args, kwargs))
            if args[1] == 'create':
                labels.update(args[i + 1].split('=', 1) for i, v in enumerate(args) if v == '--label')
                self.assertIn('shared_preload_libraries=pg_stat_statements', args)
                return cid
            if args[1] == 'inspect':
                return json.dumps({'id': cid, 'image': OwnedPostgres.image, 'imageId': 'owned',
                                   'labels': labels, 'ports': {'5432/tcp': [{'HostIp': '127.0.0.1',
                                                                             'HostPort': '54321'}]}})
            return ''

        def finite(args, **kwargs):
            calls.append((args, kwargs))
            kwargs['receipt']['absentVerified'] = True
            return node_exit

        def run(args, **kwargs):
            calls.append((args, kwargs))
            if args[:2] == ['docker', 'version'] and native_unavailable:
                raise subprocess.CalledProcessError(1, args)
            if args[0] == 'node':
                return subprocess.CompletedProcess(args, node_exit, '', '')
            if args[0] in ['docker', 'docker.exe'] and args[1] == 'inspect':
                return subprocess.CompletedProcess(args, 1, '', 'no such object')
            return subprocess.CompletedProcess(args, 0, cid, '')
        temporary_root = '/tmp/opencode' if Path('/tmp/opencode').is_dir() else None
        with tempfile.TemporaryDirectory(dir=temporary_root) as directory:
            root = Path(directory)
            with patch.object(subprocess, 'run', run), patch.object(subprocess, 'check_output', output), \
                 patch.object(RunOwned, 'root', root), patch.object(OwnedProcesses, 'run', finite), \
                 patch.dict(os.environ, {'PLAYGROUND_DEADLINE': deadline, 'DOCKER_BIN': 'docker'}), \
                 patch('socket.socket') as socket, contextlib.redirect_stdout(io.StringIO()):
                socket.return_value.__enter__.return_value.connect_ex.return_value = 0
                RunOwned.qualify(preview)
            receipt = json.loads((root / '.toolchain/integration/owned-resource-receipt.json').read_text())
        return calls, receipt

    def test_preview_ignores_expired_deadline_and_has_no_process_timeout(self):
        calls, receipt = self.execute_owner(True, '2000-01-01T00:00:00Z')
        node, = [(args, kwargs) for args, kwargs in calls if args[0] == 'node']
        self.assertTrue(node[0][-1].endswith('Preview.ts'))
        self.assertIsNone(node[1]['timeout'])
        self.assertNotIn('PLAYGROUND_DEADLINE', node[1]['env'])
        self.assertIsNone(receipt['expiry'])
        self.assertTrue(receipt['cleanup']['absentVerified'])
        self.assertTrue(receipt['privateConfigRemoved'])

    def test_integration_keeps_deadline_and_finite_timeout(self):
        deadline = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=10)).isoformat()
        calls, receipt = self.execute_owner(False, deadline)
        node, = [(args, kwargs) for args, kwargs in calls if args[0] == 'node']
        self.assertEqual(node[1]['timeout'], 450)
        self.assertEqual(node[1]['env']['PLAYGROUND_DEADLINE'], deadline)
        self.assertEqual(receipt['expiry'], deadline)
        self.assertEqual(receipt['status'], 'PASS')

    def test_expired_integration_fails_before_creation(self):
        calls, receipt = self.execute_owner(False, '2000-01-01T00:00:00Z')
        self.assertFalse(any(args[1] == 'create' for args, _ in calls))
        self.assertEqual(receipt['status'], 'FAIL')

    def test_manual_shutdown_is_not_a_failure_and_still_cleans_up(self):
        _, receipt = self.execute_owner(True, '2000-01-01T00:00:00Z', node_exit=143)
        self.assertEqual(receipt['status'], 'Stopped')
        self.assertTrue(receipt['cleanup']['absentVerified'])
        self.assertTrue(receipt['privateConfigRemoved'])

    def test_windows_desktop_fallback_when_wsl_daemon_is_unavailable(self):
        calls, receipt = self.execute_owner(True, '2000-01-01T00:00:00Z', native_unavailable=True)
        self.assertEqual(receipt['dockerClient'], 'docker.exe')
        create, = [(args, kwargs) for args, kwargs in calls if args[:2] == ['docker.exe', 'create']]
        self.assertIn('POSTGRES_PASSWORD', create[1]['env']['WSLENV'])
        self.assertTrue(receipt['cleanup']['absentVerified'])


if __name__ == '__main__':
    unittest.main()
