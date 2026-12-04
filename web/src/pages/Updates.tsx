import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpCircle, CheckCircle2, FileArchive, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import { Topbar } from '../components/Layout';
import { useFeedback } from '../components/Feedback';
import { useHosts, useSession } from '../lib/hooks';
import { withBase } from '../lib/api';

type App = { id: string; name: string; kind: string; container: string; state: string; image?: string; imageId?: string };
type Target = { id: string; host: string; name: string; root: string; project: string; error?: string; apps: App[] };
type Job = { id: string; target: string; targetName: string; service: string; createdAt: number };
type Status = { state?: string; message?: string; logs?: string; sha256?: string; image?: { imageId: string; tags: string[]; architecture: string } };
const labels: Record<string, string> = {
  validating: '校验镜像', ready: '等待更新', loading: '加载镜像', stopping: '停止旧版本', starting: '启动新版本',
  checking: '检查服务', recovering: '恢复旧版本', succeeded: '已完成', failed: '失败', needs_attention: '需要处理',
};
async function request<T>(url: string, body?: object): Promise<T> {
  const res = await fetch(withBase('/api/updates' + url), {
    method: body ? 'POST' : 'GET', credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || res.statusText);
  return value;
}
const e = encodeURIComponent;
export function Updates() {
  const { hosts } = useHosts();
  const { me } = useSession();
  const { confirm, toast } = useFeedback();
  const [targets, setTargets] = useState<Target[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selected, setSelected] = useState<Job | null>(null);
  const [status, setStatus] = useState<Status>({});
  const [targetId, setTargetId] = useState('');
  const [appId, setAppId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [adding, setAdding] = useState(false);
  const [hostId, setHostId] = useState('');
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [error, setError] = useState('');
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const [acting, setActing] = useState(false);
  const load = useCallback(async () => {
    try {
      const [t, j] = await Promise.all([request<Target[]>('/targets'), request<Job[]>('/jobs')]);
      setTargets(t); setJobs(j); setError('');
    } catch (err) { setError((err as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await request<Status>(`/targets/${e(selected.target)}/jobs/${e(selected.id)}`);
        if (active) setStatus(value);
      } catch (err) { if (active) setStatus({ message: (err as Error).message }); }
      if (active) timer = setTimeout(poll, 2500);
    };
    setStatus({}); void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [selected]);
  const target = targets.find(t => t.id === targetId);
  const app = target?.apps.find(a => a.id === appId);
  const openJob = (job: Job) => { setSelected(job); setStatus({}); };
  const add = async () => {
    try {
      await request('/targets', { host: hostId, name, root });
      setAdding(false); await load(); toast('success', '部署目录已添加');
    } catch (err) { toast('error', '添加失败', (err as Error).message); }
  };
  const upload = () => {
    if (!file || !target || !app || uploading) return;
    setUploading(true); setProgress(0); setError('');
    const xhr = new XMLHttpRequest(); xhrRef.current = xhr;
    xhr.open('POST', withBase(`/api/updates/targets/${e(target.id)}/apps/${e(app.id)}/upload?filename=${e(file.name)}`));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = ev => { if (ev.lengthComputable) setProgress(Math.round(ev.loaded / ev.total * 100)); };
    xhr.onload = async () => {
      setUploading(false); xhrRef.current = null;
      try {
        const result = JSON.parse(xhr.responseText);
        if (xhr.status >= 400) throw new Error(result.error || '上传失败');
        const job = { id: result.id, target: target.id, targetName: target.name, service: app.id, createdAt: Date.now() };
        openJob(job); await load();
      } catch (err) { setError((err as Error).message); }
    };
    xhr.onerror = () => { setUploading(false); setError('上传连接中断，请重新上传'); };
    xhr.onabort = () => { setUploading(false); setError('上传已取消'); };
    xhr.send(file);
  };
  const execute = async (rollback = false) => {
    const t = rollback ? target : targets.find(item => item.id === selected?.target);
    const service = rollback ? app?.id : selected?.service;
    if (!t || !service || acting) return;
    const ok = await confirm({ title: rollback ? `回滚 ${service}？` : `更新 ${service}？`,
      message: `${t.name} · 更新期间该应用会短暂中断。失败后将尝试恢复上一容器。`,
      confirmText: rollback ? '确认回滚' : '确认更新', danger: true });
    if (!ok) return;
    setActing(true);
    try {
      const result = await request<{ id: string }>(`/targets/${e(t.id)}/apps/${e(service)}/${rollback ? 'rollback' : 'update'}`,
        rollback ? {} : { job: selected?.id });
      openJob({ id: result.id, target: t.id, targetName: t.name, service, createdAt: Date.now() });
      await load(); toast('success', '任务已提交');
    } catch (err) { toast('error', '提交失败', (err as Error).message); }
    finally { setActing(false); }
  };
  return <>
    <Topbar crumbs={[{ label: '应用更新' }]} right={<button className="btn sm" onClick={load}><RefreshCw size={14} />刷新</button>} />
    <div className="updates-page">
      <div className="updates-heading"><div><div className="updates-eyebrow">APPLICATION RELEASES</div><h1>更新应用，更少操作</h1><p className="dim">选择应用、上传镜像包，校验后确认更新。执行日志和上一版本随时可查。</p></div>
        {!me.readOnly && <button className="btn" onClick={() => setAdding(!adding)}><Plus size={16} />添加部署目录</button>}</div>
      {error && <div role="alert" className="updates-error">{error}</div>}
      {adding && <section className="updates-card"><h3>连接部署目录</h3><div className="updates-form">
        <label>SSH 服务器<select value={hostId} onChange={ev => setHostId(ev.target.value)}><option value="">请选择</option>{hosts?.filter(h => h.type === 'ssh').map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>
        <label>显示名称<input value={name} onChange={ev => setName(ev.target.value)} placeholder="SMSA · 应用节点 01" /></label>
        <label>节点部署包根目录<input value={root} onChange={ev => setRoot(ev.target.value)} placeholder="/data/v6/out/apps-1" /></label>
        <button className="btn primary" disabled={!name || !hostId || !root} onClick={add}>读取应用清单</button>
      </div><p className="dim">先在服务器管理中添加 SSH 连接。目录中需包含随部署包生成的应用清单和更新执行器。</p></section>}
      <div className="updates-columns"><div>
        <section className="updates-card"><h3><FileArchive size={18} />上传新版本</h3><div className="updates-form stack">
          <label>部署目录<select value={targetId} disabled={uploading} onChange={ev => { setTargetId(ev.target.value); setAppId(''); setFile(null); }}><option value="">选择项目 / 节点</option>{targets.map(t => <option key={t.id} value={t.id}>{t.name} · {t.project}</option>)}</select></label>
          {target?.error && <div className="updates-error">{target.error}</div>}
          <label>应用<select value={appId} disabled={uploading} onChange={ev => setAppId(ev.target.value)}><option value="">请选择应用</option>{target?.apps.map(a => <option key={a.id} value={a.id}>{a.name} · {a.kind} · {a.state}</option>)}</select></label>
          {app && <div className="updates-current"><span className="dim">当前镜像</span><code>{app.image || '未部署'}</code><small>{app.imageId?.slice(0, 24)}</small></div>}
          <label className="updates-upload"><FileArchive size={28} /><strong>{file?.name || '选择 Docker 镜像包'}</strong><span className="dim">.tar / .tar.gz，支持数 GB 文件</span><input type="file" accept=".tar,.gz" disabled={uploading || me.readOnly} onChange={ev => setFile(ev.target.files?.[0] || null)} /></label>
          {uploading && <div><progress max="100" value={progress} style={{ width: '100%' }} /><p className="dim">已发送 {progress}%{progress === 100 ? '，等待服务器确认' : ''}</p></div>}
          <div className="row"><button className="btn primary" disabled={!file || !app || app.state === '未部署' || uploading || me.readOnly} onClick={upload}><ArrowUpCircle size={16} />{uploading ? '上传中' : '上传并校验'}</button>
            {uploading && <button className="btn" onClick={() => xhrRef.current?.abort()}>取消上传</button>}
            <button className="btn" disabled={!app || me.readOnly || acting || uploading} onClick={() => execute(true)}><RotateCcw size={15} />回滚上一版本</button></div>
        </div></section>
        <section className="updates-card"><h3>最近任务</h3>{!jobs.length && <p className="dim">暂无更新记录</p>}
          <div className="updates-history">{jobs.map(j => <button key={j.id} className={'updates-job ' + (selected?.id === j.id ? 'selected' : '')} onClick={() => openJob(j)}><strong>{j.service}</strong><span>{j.targetName}</span><small>{new Date(j.createdAt).toLocaleString()}</small></button>)}</div></section>
      </div><section className="updates-card updates-task"><div className="row"><h3 className="grow">任务详情</h3>{status.state && <span className={'updates-state ' + status.state}>{labels[status.state] || status.state}</span>}</div>
        {!selected ? <div className="updates-empty"><CheckCircle2 size={32} /><p>上传后在这里查看校验结果</p><span className="dim">确认镜像后再开始更新</span></div> : <>
          <p><strong>{selected.service}</strong> <span className="dim">· {selected.targetName}</span></p>
          <p className="dim">{status.message || '等待远程任务状态…'}</p>
          {status.image && <div className="updates-current"><span>待更新镜像</span><code>{status.image.tags.join(', ') || status.image.imageId}</code><small>{status.image.architecture}</small></div>}
          {status.sha256 && <p className="updates-digest">SHA256 {status.sha256}</p>}
          {status.state === 'ready' && <button className="btn primary" disabled={me.readOnly || acting} onClick={() => execute()}>确认更新此应用</button>}
          <pre className="updates-log">{status.logs || '任务正在准备，页面可保持打开，也可稍后返回查看。'}</pre>
        </>}
      </section></div>
    </div>
  </>;
}
