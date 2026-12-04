// Authenticated API test using real SSH transport, without copying a private key into the panel.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.PORT = process.env.QA_PORT || '18985';
process.env.HOST = '127.0.0.1';
process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dockpanel-api-test-'));
const remoteRoot = '/data/adp/lining/file-server/.dockpanel-v1-build-20261113/integration-node';
const remoteTar = '/data/adp/lining/file-server/.dockpanel-v1-build-20261113/fixture-good.tar';
const testName = 'dp-v1-test-app';

function ssh(cmd) {
  const proc = spawn('ssh', ['-o', 'BatchMode=yes', 'prod-file', cmd], { windowsHide: true });
  return proc;
}
async function exec(cmd) {
  const proc = ssh(cmd);
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });
  return new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', code => resolve({ code, stdout, stderr }));
  });
}
const { hosts } = await import('../server/hosts.js');
const originalGet = hosts.get.bind(hosts);
const fake = {
  cfg: { id: 'fixture', type: 'ssh', name: 'Integration fixture' },
  agent: { exec, async commandStream(cmd) {
    const proc = ssh(cmd);
    const duplex = Duplex.from({ readable: proc.stdout, writable: proc.stdin });
    duplex.stderr = proc.stderr;
    let code;
    proc.on('exit', value => { code = value; });
    // ssh2 Channel emits a numeric exit code with close; preserve this contract.
    const emit = duplex.emit.bind(duplex);
    duplex.emit = (event, ...args) => emit(event, ...(event === 'close' ? [code ?? 0] : args));
    return duplex;
  } },
  docker: { getContainer(name) { return { async inspect() {
    const value = await exec('docker inspect ' + name);
    if (value.code) throw new Error(value.stderr);
    return JSON.parse(value.stdout)[0];
  } }; } },
};
if (process.env.UPDATE_REAL_SSH === '1') {
  const { SshDockerAgent, sha256Fingerprint } = await import('../server/ssh-agent.js');
  const { execFileSync } = await import('node:child_process');
  const known = execFileSync('ssh-keygen', ['-F', '10.10.30.17', '-f', path.join(os.homedir(), '.ssh/known_hosts')], {encoding:'utf8'});
  const line = known.split(/\r?\n/).find(l => l && !l.startsWith('#') && l.split(/\s+/)[1] === 'ssh-ed25519');
  assert.ok(line, 'Host key must already exist in known_hosts');
  const fingerprint = sha256Fingerprint(Buffer.from(line.split(/\s+/)[2], 'base64'));
  fake.agent = new SshDockerAgent({ host:'10.10.30.17', port:22, username:'root', hostKey:fingerprint,
    privateKey:fs.readFileSync(path.join(os.homedir(), '.ssh/id_ed25519'),'utf8') });
}
hosts.get = id => id === 'fixture' ? fake : originalGet(id);
await import('../server/index.js');
const base = 'http://127.0.0.1:' + process.env.PORT;
let cookie;
async function api(url, body, headers = {}) {
  const res = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: {
    Cookie: cookie || '', Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers,
  }, body: body ? JSON.stringify(body) : undefined });
  return { res, data: await res.json() };
}
async function until(target, job, expected) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const { data } = await api(`/api/updates/targets/${target}/jobs/${job}`);
    if (data.state === expected) return data;
    if (['failed', 'needs_attention'].includes(data.state)) throw new Error(JSON.stringify(data));
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('Timed out waiting for ' + expected);
}
try {
  await new Promise(r => setTimeout(r, 700));
  assert.equal((await api('/api/updates/targets')).res.status, 401);
  const login = await api('/api/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD });
  assert.equal(login.res.status, 200);
  cookie = login.res.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('/api/updates/targets', { host: 'fixture', name: 'bad', root: '/data/../etc' })).res.status, 400);
  assert.equal((await api('/api/updates/targets', { host: 'fixture', name: 'bad', root: remoteRoot }, { Origin: 'https://foreign.test' })).res.status, 403);
  const added = await api('/api/updates/targets', { host: 'fixture', name: 'SMSA test node', root: remoteRoot });
  assert.equal(added.res.status, 200, JSON.stringify(added.data));
  const target = added.data.id;
  const readyTargets = await api('/api/updates/targets');
  assert.equal(readyTargets.data[0].apps[0].state, 'running');
  const fixture = path.join(process.env.DATA_DIR, 'image.tar');
  await new Promise((resolve, reject) => {
    const proc = spawn('scp', ['-q', 'prod-file:' + remoteTar, fixture], { windowsHide: true });
    proc.on('error', reject); proc.on('close', c => c ? reject(new Error('SCP failed')) : resolve());
  });
  const bytes = fs.statSync(fixture).size;
  const upload = await fetch(`${base}/api/updates/targets/${target}/apps/${testName}/upload?filename=release.tar`, {
    method: 'POST', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes) },
    body: fs.createReadStream(fixture), duplex: 'half',
  });
  const job = await upload.json();
  assert.equal(upload.status, 202, JSON.stringify(job));
  const validated = await until(target, job.id, 'ready');
  assert.equal(validated.bytes, bytes);
  assert.equal(validated.sha256, crypto.createHash('sha256').update(fs.readFileSync(fixture)).digest('hex'));
  const start = await api(`/api/updates/targets/${target}/apps/${testName}/update`, { job: job.id });
  assert.equal(start.res.status, 202, JSON.stringify(start.data));
  await until(target, job.id, 'succeeded');
  const undo = await api(`/api/updates/targets/${target}/apps/${testName}/rollback`, {});
  assert.equal(undo.res.status, 202, JSON.stringify(undo.data));
  await until(target, undo.data.id, 'succeeded');
  assert.ok((await api('/api/updates/jobs')).data.length >= 2);
  console.log('API_INTEGRATION_OK: auth, Origin, path restrictions, streamed ' + bytes + ' bytes, validation, update, rollback, history');
  if (process.env.KEEP_PANEL === '1') {
    console.log('PREVIEW_DATA_DIR=' + process.env.DATA_DIR);
    // Password is stored privately for browser QA, not printed to the log.
    fs.writeFileSync(path.join(process.env.DATA_DIR, 'qa-password'), process.env.ADMIN_PASSWORD, { mode: 0o600 });
    hosts.list = async () => [{ id: 'fixture', type: 'ssh', name: '测试节点', address: 'ssh://fixture', status: { state: 'online' } }];
    await new Promise(() => {});
  }
  process.exit(0);
} catch (error) { console.error(error); process.exit(1); }
