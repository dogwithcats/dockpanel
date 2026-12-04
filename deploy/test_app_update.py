import copy
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('updater', str(Path(__file__).with_name('app-update.py')))
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)


class UpdateTest(unittest.TestCase):
    def info(self):
        return {'Id': 'a' * 64, 'Image': 'sha256:old', 'Config': {'Image': 'app:latest', 'Hostname': 'a' * 12,
                'Env': ['SECRET=value'], 'Cmd': ['serve'], 'Labels': {}},
                'HostConfig': {'NetworkMode': 'platform_net', 'PortBindings': {'80/tcp': [{'HostPort': '18888'}]},
                               'Binds': ['/data/config:/config:ro']},
                'Mounts': [{'Type': 'volume', 'Destination': '/cache', 'Name': 'anon123', 'RW': True}],
                'NetworkSettings': {'Networks': {'platform_net': {'NetworkID': 'net123', 'Aliases': ['app', 'a' * 12]}}},
                'State': {'Running': True}}

    def test_spec_retains_ports_env_volumes_and_networks(self):
        old = self.info()
        before = copy.deepcopy(old)
        value = updater.creation_spec(old, 'sha256:new')
        self.assertEqual(value['Image'], 'sha256:new')
        self.assertNotIn('Hostname', value)
        self.assertEqual(value['Env'], ['SECRET=value'])
        self.assertEqual(value['HostConfig']['PortBindings'], old['HostConfig']['PortBindings'])
        self.assertEqual(value['HostConfig']['Mounts'][0]['Source'], 'anon123')
        self.assertEqual(value['NetworkingConfig']['EndpointsConfig']['platform_net']['Aliases'], ['app'])
        self.assertEqual(old, before)

    def test_failed_readiness_restores_exact_original_container(self):
        from unittest.mock import Mock
        docker = Mock()
        old = self.info()
        docker.inspect.return_value = old
        docker.call.side_effect = lambda method, url, body=None: {'Id': 'new-container'} if '/containers/create?' in url else None
        with patch.object(updater, 'ready', side_effect=[RuntimeError('bad image'), None]):
            with self.assertRaisesRegex(RuntimeError, 'previous container restored'):
                updater.replace_container(docker, 'test-app', updater.creation_spec(old, 'sha256:new'), 18888, 15, '12345678', lambda *a: None)
        calls = [call[0] for call in docker.call.call_args_list]
        self.assertIn(('DELETE', '/containers/new-container?force=1'), calls)
        self.assertIn(('POST', '/containers/' + old['Id'] + '/rename?name=test-app'), calls)
        self.assertIn(('POST', '/containers/' + old['Id'] + '/start'), calls)

    def test_failed_commit_also_recovers_original(self):
        from unittest.mock import Mock
        docker = Mock()
        docker.inspect.return_value = self.info()
        docker.call.side_effect = lambda method, url, body=None: {'Id': 'new'} if '/containers/create?' in url else None
        def bad_commit(old):
            raise OSError('disk full')
        with patch.object(updater, 'ready', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'previous container restored'):
                updater.replace_container(docker, 'test-app', updater.creation_spec(self.info(), 'sha256:new'), 18888, 15,
                                          '12345678', lambda *a: None, bad_commit)

    def test_docker_save_metadata_and_reject_multiple_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'image.tar.gz'
            for count in (1, 2):
                with tarfile.open(str(file), 'w:gz') as stream:
                    entries = {'manifest.json': json.dumps([{'Config': 'config.json', 'RepoTags': ['app:latest']}] * count).encode(),
                               'config.json': json.dumps({'architecture': 'amd64', 'os': 'linux', 'rootfs': {}}).encode()}
                    for name, data in entries.items():
                        member = tarfile.TarInfo(name); member.size = len(data)
                        stream.addfile(member, io.BytesIO(data))
                if count == 1:
                    value = updater.image_metadata(file)
                    self.assertEqual(value['architecture'], 'amd64')
                    self.assertTrue(value['imageId'].startswith('sha256:'))
                else:
                    with self.assertRaises(ValueError):
                        updater.image_metadata(file)


if __name__ == '__main__':
    unittest.main()
