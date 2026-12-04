#!/usr/bin/env python3
"""DockPanel application updater. Runs on the Docker host; Python 3 stdlib only."""
import argparse
import copy
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tarfile
import time
import uuid


def atomic_json(file, value):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = file.with_suffix('.tmp')
    with tmp.open('w') as out:
        os.chmod(str(tmp), 0o600)
        json.dump(value, out)
        out.flush()
        os.fsync(out.fileno())
    os.replace(str(tmp), str(file))


class UnixConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/var/run/docker.sock')


class Docker:
    def call(self, method, url, body=None):
        conn = UnixConnection('localhost', timeout=45)
        try:
            conn.request(method, '/v1.41' + url, None if body is None else json.dumps(body),
                         {'Content-Type': 'application/json'})
            response = conn.getresponse()
            data = response.read()
            value = json.loads(data) if data else None
            if response.status >= 400:
                raise RuntimeError('Docker HTTP %s: %s' % (response.status, (value or {}).get('message', 'error')))
            return value
        finally:
            conn.close()

    def inspect(self, name):
        return self.call('GET', '/containers/%s/json' % name)


def image_metadata(archive):
    """Read docker-save metadata without extracting any archive entry."""
    with tarfile.open(str(archive), 'r|*') as stream:
        manifest = None
        configs = {}
        for member in stream:
            name = member.name[2:] if member.name.startswith('./') else member.name
            if name == 'manifest.json':
                if not member.isfile() or member.size > 1024 * 1024:
                    raise ValueError('Invalid image manifest')
                manifest = json.load(stream.extractfile(member))
            elif member.isfile() and member.size <= 8 * 1024 * 1024 and (name.endswith('.json') or '/blobs/sha256/' in '/' + name):
                data = stream.extractfile(member).read()
                try:
                    value = json.loads(data)
                    if isinstance(value, dict) and 'architecture' in value and 'rootfs' in value:
                        configs[name] = (value, hashlib.sha256(data).hexdigest())
                except (ValueError, UnicodeDecodeError):
                    pass
            if manifest is not None and len(manifest) == 1 and manifest[0].get('Config') in configs:
                break
        if not isinstance(manifest, list) or len(manifest) != 1:
            raise ValueError('Upload a docker save archive containing exactly one image')
        entry = manifest[0]
        if entry.get('Config') not in configs:
            raise ValueError('Image config missing or unsupported archive format')
        config, digest = configs[entry['Config']]
        if config.get('os') != 'linux':
            raise ValueError('Only Linux images are supported')
        return {'imageId': 'sha256:' + digest, 'architecture': config.get('architecture'),
                'os': config.get('os'), 'tags': entry.get('RepoTags') or []}


def creation_spec(info, image_id):
    spec = copy.deepcopy(info['Config'])
    spec['Image'] = image_id
    if spec.get('Hostname') == info['Id'][:12]:
        spec.pop('Hostname', None)
    host = copy.deepcopy(info['HostConfig'])
    # Docker normally creates a new anonymous volume. Reattach the previous volume instead.
    explicit = {item['Target'] for item in host.get('Mounts') or []}
    binds = host.get('Binds') or []
    for mount in info.get('Mounts', []):
        dest = mount['Destination']
        if mount['Type'] == 'volume' and dest not in explicit and not any((':' + dest) in b for b in binds):
            host.setdefault('Mounts', []).append({'Type': 'volume', 'Source': mount['Name'], 'Target': dest,
                                                'ReadOnly': not mount.get('RW', True)})
    spec['HostConfig'] = host
    mode = host.get('NetworkMode', '')
    if mode.startswith('container:'):
        raise ValueError('Containers sharing another container network namespace are unsupported')
    if mode not in ('host', 'none'):
        endpoints = {}
        for name, endpoint in info.get('NetworkSettings', {}).get('Networks', {}).items():
            endpoints[name] = {key: copy.deepcopy(endpoint[key]) for key in ('IPAMConfig', 'Aliases', 'Links', 'DriverOpts')
                               if endpoint.get(key) is not None}
            if endpoints[name].get('Aliases'):
                endpoints[name]['Aliases'] = [a for a in endpoints[name]['Aliases'] if a not in (info['Id'], info['Id'][:12])]
        spec['NetworkingConfig'] = {'EndpointsConfig': endpoints}
    return spec


def ready(docker, name, port, timeout):
    deadline = time.monotonic() + timeout
    consecutive = 0
    while time.monotonic() < deadline:
        info = docker.inspect(name)
        state = info['State']
        if state.get('Status') in ('exited', 'dead'):
            raise RuntimeError('Container exited before readiness')
        health = state.get('Health', {}).get('Status')
        port_ok = False
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=2):
                port_ok = True
        except OSError:
            pass
        if state.get('Running') and not state.get('Restarting') and health in (None, 'healthy') and port_ok:
            consecutive += 1
            if consecutive >= 3:
                return
        else:
            consecutive = 0
        time.sleep(2)
    raise RuntimeError('Readiness timed out')


def set_image_env(file, image):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    lines = file.read_text().splitlines() if file.exists() else []
    lines = [line for line in lines if not line.startswith('IMAGE_REF=')]
    tmp = file.with_suffix('.tmp')
    tmp.write_text('\n'.join(lines + ['IMAGE_REF=' + image]) + '\n')
    os.chmod(str(tmp), 0o600)
    os.replace(str(tmp), str(file))


def replace_container(docker, name, spec, port, timeout, job, phase, commit=None):
    old = docker.inspect(name)
    backup = name + '-dp-' + job[:8]
    disconnected = []
    renamed = False
    new_id = None
    try:
        phase('stopping', 'Stopping previous container')
        docker.call('POST', '/containers/%s/stop?t=30' % old['Id'])
        docker.call('POST', '/containers/%s/rename?name=%s' % (old['Id'], backup))
        renamed = True
        for network, endpoint in old.get('NetworkSettings', {}).get('Networks', {}).items():
            if old['HostConfig'].get('NetworkMode') not in ('host', 'none'):
                docker.call('POST', '/networks/%s/disconnect' % endpoint['NetworkID'], {'Container': old['Id'], 'Force': True})
                disconnected.append((endpoint['NetworkID'], creation_spec(old, old['Image'])['NetworkingConfig']['EndpointsConfig'][network]))
        phase('starting', 'Creating container with validated image ID')
        created = docker.call('POST', '/containers/create?name=' + name, spec)
        new_id = created['Id']
        docker.call('POST', '/containers/%s/start' % new_id)
        phase('checking', 'Checking container state, health and application port')
        ready(docker, name, port, timeout)
        if commit:
            commit(old)
    except Exception as error:
        phase('recovering', 'Update failed; restoring previous container')
        try:
            if new_id:
                docker.call('DELETE', '/containers/%s?force=1' % new_id)
            if renamed:
                docker.call('POST', '/containers/%s/rename?name=%s' % (old['Id'], name))
            for network, endpoint in disconnected:
                docker.call('POST', '/networks/%s/connect' % network, {'Container': old['Id'], 'EndpointConfig': endpoint})
            if old['State'].get('Running'):
                docker.call('POST', '/containers/%s/start' % old['Id'])
                ready(docker, name, port, timeout)
        except Exception as recovery:
            raise RuntimeError('Update failed (%s); recovery failed (%s). Backup: %s' % (error, recovery, backup))
        raise RuntimeError('Update failed; previous container restored: %s' % error)
    # Keep the original until the caller has committed env and history successfully.
    return old, new_id


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--service', required=True)
    parser.add_argument('--job', required=True)
    parser.add_argument('--action', choices=['validate', 'update', 'rollback'], required=True)
    args = parser.parse_args()
    uuid.UUID(args.job)
    root = Path(args.root).resolve()
    manifest = json.loads((root / 'config/dockpanel/apps.json').read_text())
    service = next(item for item in manifest['apps'] if item['id'] == args.service)
    name = service['container']
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', name):
        raise ValueError('Invalid container name')
    folder = root / 'state/dockpanel/jobs' / args.job
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (folder / 'job.lock').open('w') as job_lock:
        fcntl.flock(job_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        status_file = folder / 'status.json'
        previous = json.loads(status_file.read_text()) if status_file.exists() else {}
        allowed = {'validate': (None,), 'update': ('ready',), 'rollback': (None,)}
        if previous.get('state') not in allowed[args.action]:
            raise ValueError('Job already started or not ready')
        state = {'id': args.job, 'service': args.service, 'action': args.action, 'startedAt': time.time()}

        def phase(code, message):
            state.update(state=code, message=message, updatedAt=time.time())
            atomic_json(status_file, state)
            print(time.strftime('%Y-%m-%d %H:%M:%S'), message, flush=True)

        try:
            # Lock by container across deployment roots on the same Docker host.
            lock_path = Path('/var/lock') / ('dockpanel-' + name + '.lock')
            with lock_path.open('w') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise RuntimeError('Another task is running for this application')
                docker = Docker()
                current = docker.inspect(name)
                if current.get('Config', {}).get('Labels', {}).get('dockpanel.protected') == 'true':
                    raise ValueError('Container is protected')
                if current['State'].get('Paused'):
                    raise ValueError('Unpause application before update')
                compose_files = current.get('Config', {}).get('Labels', {}).get('com.docker.compose.project.config_files', '')
                if compose_files and not all(str(Path(f).resolve()).startswith(str(root) + '/') for f in compose_files.split(',')):
                    raise ValueError('Container belongs to a different deployment directory')
                history = root / 'state/dockpanel/history' / name
                if args.action == 'validate':
                    phase('validating', 'Validating archive and checksum')
                    archive = folder / 'image.tar'
                    meta = image_metadata(archive)
                    arch = docker.call('GET', '/info')['Architecture']
                    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(arch, arch)
                    if meta['architecture'] != arch:
                        raise ValueError('Image architecture %s does not match host %s' % (meta['architecture'], arch))
                    digest = hashlib.sha256()
                    with archive.open('rb') as data:
                        for block in iter(lambda: data.read(1024 * 1024), b''):
                            digest.update(block)
                    state.update(image=meta, sha256=digest.hexdigest(), bytes=archive.stat().st_size)
                    phase('ready', 'Image validated; waiting for update confirmation')
                    return
                timeout = max(15, min(900, int(service.get('timeout', 180))))
                port = int(service['port'])
                # Snapshot BEFORE loading: tags in the archive may overwrite current tags.
                atomic_json(folder / 'before.json', current)
                docker.call('POST', '/images/%s/tag?repo=dockpanel-backup/%s&tag=%s' % (current['Image'], name, args.job))
                if args.action == 'update':
                    meta = previous['image']
                    phase('loading', 'Loading validated Docker image archive')
                    digest = hashlib.sha256()
                    with (folder / 'image.tar').open('rb') as data:
                        for block in iter(lambda: data.read(1024 * 1024), b''):
                            digest.update(block)
                    if digest.hexdigest() != previous['sha256']:
                        raise ValueError('Archive changed since validation')
                    subprocess.run(['docker', 'load', '-i', str(folder / 'image.tar')], check=True)
                    loaded = docker.call('GET', '/images/%s/json' % meta['imageId'])
                    if loaded['Architecture'] != meta['architecture'] or loaded['Os'] != 'linux':
                        raise ValueError('Loaded image does not match validated metadata')
                    target_spec = creation_spec(current, meta['imageId'])
                else:
                    saved = json.loads((history / 'previous.json').read_text())
                    target_spec = creation_spec(saved, saved['Image'])
                    docker.call('GET', '/images/%s/json' % saved['Image'])
                # Journal can be used to recover even if the host is powered off mid-update.
                atomic_json(folder / 'target.json', target_spec)
                env = root / service['envFile'] if service.get('envFile') else None
                tracked = [history / 'previous.json', history / 'current.json']
                if env:
                    tracked += [env, env.with_name(env.name + '.previous')]
                original_files = {str(f): f.read_bytes() if f.exists() else None for f in tracked}

                def commit(old):
                    try:
                        if env:
                            set_image_env(env.with_name(env.name + '.previous'), old['Image'])
                            set_image_env(env, target_spec['Image'])
                        atomic_json(history / 'previous.json', old)
                        atomic_json(history / 'current.json', docker.inspect(name))
                    except Exception:
                        for file, content in original_files.items():
                            file = Path(file)
                            if content is None:
                                if file.exists():
                                    file.unlink()
                            else:
                                file.write_bytes(content)
                        raise

                old, new_id = replace_container(docker, name, target_spec, port, timeout, args.job, phase, commit)
                try:
                    docker.call('DELETE', '/containers/%s' % old['Id'])
                except Exception:
                    phase('needs_attention', 'Application ready; stopped backup cleanup failed: ' + old['Id'][:12])
                    return
                state.update(imageId=target_spec['Image'])
                phase('succeeded', 'Application %s completed; previous image retained for rollback' % args.action)
        except Exception as error:
            phase('failed' if state.get('state') != 'needs_attention' else 'needs_attention', str(error))
            sys.exit(1)


if __name__ == '__main__':
    main()
