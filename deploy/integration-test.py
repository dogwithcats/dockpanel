"""Isolated real-Docker update tests. Only touches containers prefixed dp-v1-test-."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

BASE = Path('/data/adp/lining/file-server/.dockpanel-v1-build-20261113')
ROOT = BASE / 'integration-node'
NAME = 'dp-v1-test-app'
TAG = 'dockpanel-v1-test:latest'
PORT = 19881
RUNNER = BASE / 'dockpanel/deploy/app-update.py'


def run(*args):
    return subprocess.check_output(args, universal_newlines=True).strip()


def job(action, id=None):
    id = id or str(uuid.uuid4())
    proc = subprocess.run(['python3', str(RUNNER), '--root', str(ROOT), '--service', NAME,
                           '--job', id, '--action', action])
    return id, json.loads((ROOT / 'state/dockpanel/jobs' / id / 'status.json').read_text()), proc.returncode


def archive(version, broken=False):
    build = BASE / ('fixture-' + version)
    build.mkdir(exist_ok=True)
    (build / 'Dockerfile').write_text('FROM digit-force-docker.pkg.coding.net/nexus/docker-hosted/nginx:1.30.4\n'
                                    'LABEL dockpanel.test.version="%s"\n' % version +
                                    ('RUN echo invalid-config > /etc/nginx/nginx.conf\n' if broken else ''))
    run('docker', 'build', '-t', TAG, str(build))
    file = BASE / ('fixture-' + version + '.tar')
    run('docker', 'save', '-o', str(file), TAG)
    return file, run('docker', 'image', 'inspect', TAG, '--format', '{{.Id}}')


def validate(file):
    id = str(uuid.uuid4())
    folder = ROOT / 'state/dockpanel/jobs' / id
    folder.mkdir(parents=True)
    os.link(str(file), str(folder / 'image.tar'))
    _, result, code = job('validate', id)
    assert code == 0 and result['state'] == 'ready', result
    return id


def main():
    (ROOT / 'config/dockpanel').mkdir(parents=True, exist_ok=True)
    (ROOT / 'scripts').mkdir(exist_ok=True)
    (ROOT / 'scripts/dockpanel-update.py').write_bytes(RUNNER.read_bytes())
    (ROOT / 'config/dockpanel/apps.json').write_text(json.dumps({'version': 1, 'project': 'integration-test', 'apps': [
        {'id': NAME, 'name': NAME, 'container': NAME, 'port': PORT, 'timeout': 15, 'kind': 'Java', 'envFile': 'apps/runtime/containers/env/test.env'}]}))
    old_tar, old_image = archive('old')
    run('docker', 'network', 'create', 'dp-v1-test-network')
    run('docker', 'run', '-d', '--name', NAME, '--network', 'dp-v1-test-network', '--network-alias', 'test-alias',
        '-p', '127.0.0.1:%s:80' % PORT, '-e', 'TEST_MARKER=retained', '-v', '/usr/share/nginx/html', old_image)
    old = json.loads(run('docker', 'inspect', NAME))[0]
    good_tar, good_image = archive('good')
    id = validate(good_tar)
    _, state, code = job('update', id)
    assert code == 0 and state['state'] == 'succeeded', state
    good = json.loads(run('docker', 'inspect', NAME))[0]
    assert good['Image'] == good_image
    assert good['HostConfig']['PortBindings'] == old['HostConfig']['PortBindings']
    assert good['Mounts'][0]['Name'] == old['Mounts'][0]['Name']
    assert 'TEST_MARKER=retained' in good['Config']['Env']
    assert 'test-alias' in good['NetworkSettings']['Networks']['dp-v1-test-network']['Aliases']
    bad_tar, bad_image = archive('broken', True)
    id = validate(bad_tar)
    _, state, code = job('update', id)
    assert code != 0 and 'previous container restored' in state['message'], state
    restored = json.loads(run('docker', 'inspect', NAME))[0]
    assert restored['Id'] == good['Id'] and restored['State']['Running']
    _, state, code = job('rollback')
    assert code == 0 and state['state'] == 'succeeded', state
    rolled_back = json.loads(run('docker', 'inspect', NAME))[0]
    assert rolled_back['Image'] == old_image, 'Rollback must use original ID even after tag overwrite'
    assert rolled_back['Mounts'][0]['Name'] == old['Mounts'][0]['Name']
    assert old_image != run('docker', 'image', 'inspect', TAG, '--format', '{{.Id}}')
    print('INTEGRATION_OK: update, env/ports/anonymous-volume/network retention, failed update recovery, same-tag rollback')
    # Keep only this isolated test container for the authenticated upload API test.
    (BASE / 'fixture-result.json').write_text(json.dumps({'root': str(ROOT), 'container': NAME, 'archive': str(good_tar)}))


if __name__ == '__main__':
    main()
