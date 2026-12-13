"""Loopback-only Docker boundary shared by Linux/WSL playground supervisors."""
import json
import os
import re
import secrets
import socket
import subprocess
import time

image = 'postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea'
project = '52ccc13e-4995-4a3f-be37-6f4cf6bebe3e'


def client():
    configured = os.environ.get('DOCKER_BIN', 'docker')
    if configured != 'docker':
        return configured
    try:
        subprocess.run(['docker', 'version', '--format', '{{.Server.Version}}'],
                       capture_output=True, check=True, timeout=10)
        return 'docker'
    except (OSError, subprocess.SubprocessError):
        return 'docker.exe'


class Database:
    def __init__(self, docker, task, deadline, *, user='react_probe', database=None, env=None):
        self.docker = docker
        self.env = env
        self.labels = {'project': project, 'task': task, 'issue': task, 'owner': secrets.token_hex(16)}
        if deadline is None:
            self.labels['lifetime'] = 'manual-preview'
        else:
            self.labels.update(deadline=deadline, expires=deadline)
        self.user = user
        self.database = database or user
        self.password = secrets.token_hex(32)
        self.cid = None
        self.port = None
        self.private = []

    def output(self, *args, env=None, timeout=10):
        return subprocess.check_output([self.docker, *args], env=env or self.env, text=True,
                                       stderr=subprocess.PIPE, timeout=timeout).strip()

    def inspect(self):
        # Never materialize the container environment in the evidence.
        data = json.loads(self.output('inspect', '--format',
                          '{"id":{{json .Id}},"image":{{json .Config.Image}},"imageId":{{json .Image}},'
                          '"labels":{{json .Config.Labels}},"ports":{{json .NetworkSettings.Ports}}}', self.cid))
        if data['id'] != self.cid or data['image'] != image or any(
                data['labels'].get(key) != value for key, value in self.labels.items()):
            raise RuntimeError('refusing foreign container')
        return data

    def start(self, receipt, *, statistics=False):
        env = dict(self.env if self.env is not None else os.environ, POSTGRES_USER=self.user,
                   POSTGRES_DB=self.database, POSTGRES_PASSWORD=self.password)
        if self.docker.endswith('.exe'):
            env['WSLENV'] = ':'.join(filter(None, [env.get('WSLENV'), 'POSTGRES_USER',
                                                    'POSTGRES_DB', 'POSTGRES_PASSWORD']))
        labels = [arg for key, value in self.labels.items() for arg in ('--label', key + '=' + value)]
        settings = ['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'] if statistics else []
        name = self.labels['task'].lower() + '-pg-' + secrets.token_hex(6)
        cid = self.output('create', '--name', name, *labels, '--publish', '127.0.0.1::5432',
                          '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_USER', '-e', 'POSTGRES_DB',
                          '-e', 'POSTGRES_PASSWORD', image, *settings, timeout=30, env=env)
        if not re.fullmatch('[a-f0-9]{64}', cid):
            raise RuntimeError('expected full container ID')
        self.cid = cid
        receipt.update(containerId=cid, containerName=name, cleanupHandle=[self.docker, 'rm', '--force', cid])
        self.output('start', cid, timeout=30)
        data = self.inspect()
        ports = data['ports']
        binding, = ports['5432/tcp']
        if set(ports) != {'5432/tcp'} or binding['HostIp'] != '127.0.0.1':
            raise RuntimeError('expected a loopback-only PG binding')
        port = int(binding['HostPort'])
        if not 1 <= port <= 65535:
            raise RuntimeError('invalid PG port')
        self.port = port
        receipt.update(ports=ports, imageId=data['imageId'])
        for _ in range(40):
            ready = subprocess.run([self.docker, 'exec', cid, 'pg_isready', '-h', '127.0.0.1',
                                    '-U', self.user, '-d', self.database], env=self.env,
                                   capture_output=True, timeout=5)
            if not ready.returncode:
                with socket.socket() as probe:
                    probe.settimeout(1)
                    if probe.connect_ex(('127.0.0.1', port)) == 0:
                        receipt['hostTcpReady'] = True
                        return
            time.sleep(.25)
        raise RuntimeError('bounded PG readiness failed')

    def configuration(self, directory, schema):
        config = {'user': self.user, 'database': self.database, 'password': self.password,
                  'host': '127.0.0.1', 'port': self.port, 'schema': schema,
                  **{key: secrets.token_hex(32) for key in ['encryptionKey', 'fingerprintKey', 'cursorKey']}}
        path = directory / ('private-' + secrets.token_hex(8) + '.json')
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
            self.private.append(path)
            json.dump(config, stream)
        return path, config

    def cleanup(self, receipt):
        errors = []
        cid = self.cid
        cleanup = receipt['cleanup'] = {'exit': None, 'absentVerified': False}
        if cid:
            try:
                self.inspect()
                removed = subprocess.run([self.docker, 'rm', '--force', cid], env=self.env,
                                         capture_output=True, text=True, timeout=30)
                cleanup.update(exit=removed.returncode, removedId=removed.stdout.strip())
                if removed.returncode:
                    errors.append('container-removal-failed')
            except Exception as error:
                errors.append('container-removal-' + type(error).__name__)
            try:
                check = subprocess.run([self.docker, 'inspect', '--format', '{{.Id}}', cid],
                                       env=self.env, capture_output=True, text=True, timeout=10)
                absent = check.returncode != 0 and any(message in check.stderr.lower() for message in
                                                       ['no such object', 'no such container'])
                cleanup.update(absentVerified=absent, inspectExit=check.returncode)
                if not absent:
                    errors.append('container-absence-unverified')
            except Exception as error:
                errors.append('container-inspect-' + type(error).__name__)
        for path in self.private:
            try:
                path.unlink(missing_ok=True)
                if path.exists():
                    errors.append('private-config-remains')
            except OSError as error:
                errors.append('private-config-' + type(error).__name__)
        receipt['privateConfigRemoved'] = not any(item.startswith('private-config') for item in errors)
        receipt['cleanupErrors'] = errors
        if errors:
            receipt['status'] = 'FAIL'
