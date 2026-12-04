import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { audit } from './audit.js';
import { clientIp } from './auth.js';
import { config } from './config.js';
import { hosts } from './hosts.js';

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const error = (msg, statusCode = 400) => Object.assign(new Error(msg), { statusCode });
export const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export function validRoot(value) {
  return typeof value === 'string' && /^\/[A-Za-z0-9_./-]+$/.test(value) && value !== '/' &&
    value.split('/').every(p => p !== '.' && p !== '..');
}
const store = path.join(config.dataDir, 'update-targets.json');
const recent = path.join(config.dataDir, 'update-jobs.json');
const maxBytes = Number(process.env.UPDATE_MAX_BYTES || 16 * 1024 ** 3);
const uploadLocks = new Set();
function read(file) { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []; }
function save(file, value) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
function mutable(_req, _res, next) {
  if (config.readOnly) return next(error('当前为只读模式', 403));
  next();
}
function agentFor(host) {
  const agent = hosts.get(host).agent;
  if (!agent) throw error('第一版应用更新使用 SSH 服务器，请在服务器管理中添加 SSH 连接');
  return agent;
}
function targetFor(id) {
  const target = read(store).find(t => t.id === id);
  if (!target) throw error('部署目录不存在', 404);
  return target;
}
async function exec(target, command) {
  const result = await agentFor(target.host).exec(command, 20000);
  if (result.code !== 0) throw error(result.stderr || result.stdout || '远程命令失败', 502);
  return result.stdout;
}
async function manifest(target) {
  const value = JSON.parse(await exec(target, `cat ${quote(target.root + '/config/dockpanel/apps.json')}`));
  if (value.version !== 1 || !Array.isArray(value.apps)) throw error('部署目录缺少有效应用清单');
  return value;
}
async function serviceFor(target, id) {
  const app = (await manifest(target)).apps.find(a => a.id === id);
  if (!app) throw error('应用不在部署清单中');
  return app;
}
const validJob = id => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
function jobFolder(target, id) {
  if (!validJob(id)) throw error('无效任务 ID');
  return `${target.root}/state/dockpanel/jobs/${id}`;
}
async function launch(target, service, id, action) {
  const folder = jobFolder(target, id);
  const command = ['python3', quote(target.root + '/scripts/dockpanel-update.py'), '--root', quote(target.root),
    '--service', quote(service), '--job', quote(id), '--action', quote(action)].join(' ');
  await exec(target, `mkdir -p ${quote(folder)} && chmod 700 ${quote(folder)} && nohup ${command} >>${quote(folder + '/task.log')} 2>&1 </dev/null &`);
}
function remember(target, id, service, user) {
  const jobs = read(recent).filter(j => j.id !== id || j.target !== target.id);
  save(recent, [{ id, target: target.id, targetName: target.name, service, user, createdAt: Date.now() }, ...jobs].slice(0, 500));
}

export const updatesRouter = express.Router();
updatesRouter.get('/targets', wrap(async (_req, res) => {
  const values = await Promise.all(read(store).map(async target => {
    try {
      const data = await manifest(target);
      const docker = hosts.docker(target.host);
      const apps = await Promise.all(data.apps.map(async app => {
        try {
          const info = await docker.getContainer(app.container).inspect();
          return { ...app, state: info.State.Status, image: info.Config.Image, imageId: info.Image };
        } catch { return { ...app, state: '未部署' }; }
      }));
      return { ...target, project: data.project, apps };
    } catch (e) { return { ...target, error: e.message, apps: [] }; }
  }));
  res.json(values);
}));
updatesRouter.post('/targets', mutable, wrap(async (req, res) => {
  const { host, name, root } = req.body;
  if (!validRoot(root) || !name || String(name).length > 80) throw error('请填写名称和绝对部署目录');
  agentFor(host);
  const target = { id: crypto.randomUUID(), host, name: String(name), root: root.replace(/\/+$/, '') };
  const data = await manifest(target);
  const existing = read(store);
  if (existing.some(t => t.host === host && t.root === target.root)) throw error('该部署目录已经添加');
  save(store, [...existing, target]);
  audit({ user: req.user, ip: clientIp(req), action: 'update-target-add', host, target: target.id, ok: true, detail: target.root });
  res.json({ ...target, project: data.project });
}));
updatesRouter.get('/jobs', (_req, res) => res.json(read(recent)));
updatesRouter.get('/targets/:target/jobs/:job', wrap(async (req, res) => {
  const target = targetFor(req.params.target);
  const folder = jobFolder(target, req.params.job);
  const result = await exec(target, `if test -f ${quote(folder + '/status.json')}; then cat ${quote(folder + '/status.json')}; else printf '{}' ; fi`);
  const logs = await exec(target, `if test -f ${quote(folder + '/task.log')}; then tail -c 65536 ${quote(folder + '/task.log')}; fi`);
  res.json({ ...JSON.parse(result), id: req.params.job, logs });
}));
updatesRouter.post('/targets/:target/apps/:service/upload', mutable, wrap(async (req, res) => {
  const target = targetFor(req.params.target);
  await serviceFor(target, req.params.service);
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) throw error('镜像包大小无效或超出上限', 413);
  const filename = String(req.query.filename || '');
  if (!/\.(tar|tar\.gz)$/i.test(filename)) throw error('请选择 docker save 导出的 .tar 或 .tar.gz 镜像包');
  const key = target.host + ':' + target.root + ':' + req.params.service;
  if (uploadLocks.has(key)) throw error('该应用正在上传镜像', 409);
  uploadLocks.add(key);
  const id = crypto.randomUUID();
  const folder = jobFolder(target, id);
  let stream;
  try {
    const required = size * 3;
    await exec(target, `python3 -c ${quote('import os,sys; s=os.statvfs(sys.argv[1]); assert s.f_bavail*s.f_frsize>int(sys.argv[2]), "Insufficient disk space (reserve 3x archive size)"')} ${quote(target.root)} ${required}`);
    await exec(target, `mkdir -p ${quote(folder)} && chmod 700 ${quote(folder)}`);
    stream = await agentFor(target.host).commandStream(`umask 077; cat > ${quote(folder + '/image.part')}`);
    let received = 0;
    const digest = crypto.createHash('sha256');
    let stderr = '';
    stream.stderr.on('data', data => { if (stderr.length < 4000) stderr += data; });
    stream.resume();
    const closed = new Promise((resolve, reject) => {
      stream.once('close', code => code === 0 ? resolve() : reject(error(stderr || '上传连接关闭', 502)));
      stream.once('error', reject);
    });
    // Attach failure handling before starting the potentially long upload.
    closed.catch(() => {});
    const limiter = new Transform({ transform(chunk, _encoding, cb) {
      received += chunk.length;
      if (received > maxBytes || received > size) return cb(error('上传超过声明大小', 413));
      digest.update(chunk);
      cb(null, chunk);
    }});
    req.setTimeout(60 * 60 * 1000);
    await pipeline(req, limiter, stream);
    await closed;
    if (received !== size) throw error('上传不完整，请重试');
    await exec(target, `mv ${quote(folder + '/image.part')} ${quote(folder + '/image.tar')}`);
    remember(target, id, req.params.service, req.user);
    await launch(target, req.params.service, id, 'validate');
    audit({ user: req.user, ip: clientIp(req), action: 'application-upload', host: target.host, target: req.params.service,
      ok: true, detail: `${id} ${received} bytes SHA256 ${digest.digest('hex')}` });
    res.status(202).json({ id });
  } catch (e) {
    stream?.destroy();
    // Only this generated task's incomplete upload is removed.
    await exec(target, `rm -f ${quote(folder + '/image.part')}`).catch(() => {});
    audit({ user: req.user, ip: clientIp(req), action: 'application-upload', host: target.host, target: req.params.service, ok: false, detail: e.message });
    throw e;
  } finally { uploadLocks.delete(key); }
}));
updatesRouter.post('/targets/:target/apps/:service/update', mutable, wrap(async (req, res) => {
  const target = targetFor(req.params.target);
  await serviceFor(target, req.params.service);
  const folder = jobFolder(target, req.body.job);
  const state = JSON.parse(await exec(target, `cat ${quote(folder + '/status.json')}`));
  if (state.state !== 'ready' || state.service !== req.params.service) throw error('请先完成镜像上传和校验', 409);
  await launch(target, req.params.service, req.body.job, 'update');
  audit({ user: req.user, ip: clientIp(req), action: 'application-update', host: target.host, target: req.params.service, ok: true, detail: 'submitted ' + req.body.job });
  res.status(202).json({ id: req.body.job });
}));
updatesRouter.post('/targets/:target/apps/:service/rollback', mutable, wrap(async (req, res) => {
  const target = targetFor(req.params.target);
  await serviceFor(target, req.params.service);
  const id = crypto.randomUUID();
  remember(target, id, req.params.service, req.user);
  await launch(target, req.params.service, id, 'rollback');
  audit({ user: req.user, ip: clientIp(req), action: 'application-rollback', host: target.host, target: req.params.service, ok: true, detail: 'submitted ' + id });
  res.status(202).json({ id });
}));
