# 应用更新控制台 · 第一版

用于 deploy_smsa 和 deploy_sm 的 Java、AI 应用镜像更新。更新前先通过原部署流程完成首次安装。本版不更新前端静态包，也不执行数据库迁移。

## 安装面板

在选定的应用节点上，将 `dockpanel-apps-1.0.0-amd64.tar` 放入部署包的 `offline/images/`。节点根目录指包含 `bin/`、`scripts/`、`config/` 的目录；可为 `/data`，也可以是 `/data/v6/out/apps-1`。

```bash
cd <应用节点根目录>
mkdir -p compose/dockpanel
vi compose/dockpanel/.env
```

填写：

```dotenv
DOCKPANEL_PASSWORD=请设置独立的管理员密码
DOCKPANEL_BIND=127.0.0.1
DOCKPANEL_PORT=18080
```

```bash
chmod 600 compose/dockpanel/.env
bash bin/deploy_dockpanel.sh
```

默认在服务器本地监听 18080，可通过 SSH 转发访问。如需内网直接访问，按现场网络规划修改 `DOCKPANEL_BIND`。面板数据保存在节点目录 `volumes/dockpanel/`。每套实际环境运行一个面板即可，勿将两份交付目录同时作为同一容器的部署来源。

## 添加应用

1. 登录面板，进入“服务器管理”，添加应用所在服务器的 SSH 连接。使用现场专用凭据，不要拷贝交付服务器或个人电脑的运维私钥。
2. SSH 登录用户需要能直接管理 Docker，并可读写节点部署目录及 `/var/lock`；第一版使用 root。目标机需要 `python3`、`docker`、`nohup`，标准 Docker socket 为 `/var/run/docker.sock`。
3. 进入“应用更新 → 添加部署目录”，选择 SSH 服务器并填写节点根目录。
4. Java 使用 apps 节点目录；AI 使用 ai 节点目录。清单位于 `config/dockpanel/apps.json`，执行器位于 `scripts/dockpanel-update.py`，生成部署包时自动附带。

## 更新流程

1. 选择项目、节点和具体应用，上传 `docker save` 生成的单镜像 `.tar` 或 `.tar.gz`。默认上限 16 GiB，目标目录要求至少 3 倍压缩包大小的剩余空间。
2. 等待 SHA256、镜像架构和镜像元数据校验，确认页面显示的目标镜像正确。
3. 点击“确认更新”，面板提交后台任务。任务开始后关闭页面或重启面板不会终止远端任务；上传尚未完成时关闭页面需重新上传。
4. 任务保留旧容器配置和镜像 ID，停止旧容器后创建新容器，保留环境变量、启动命令、端口、挂载、命名及匿名卷和网络。旧容器只在状态、镜像自带健康检查（若有）和应用端口连续通过后移除，不删除卷。
5. 失败自动尝试恢复旧容器。成功后更新 Java/Compose AI 的 IMAGE_REF 状态文件为不可变镜像 ID，可继续使用现有 appctl/aictl 启停；deploy_sm 的 sa-diagnosis 由面板保留运行快照，其原始重部署脚本仍按离线包部署。
6. 需要撤回时选择应用，点击“回滚上一版本”。回滚仅恢复容器和镜像；持久化数据变更及数据库迁移不在回滚范围内。

更新检查以容器状态、健康检查和宿主机 TCP 端口为准，请另行验收业务功能；不以端口检查代替完整功能验收。不自动重写 Nacos 和应用配置。同一个容器同一时间只能有一个更新任务。

## 日志、备份和异常恢复

节点 `state/dockpanel/jobs/<任务ID>/` 保存状态、日志、更新前容器快照和目标配置；`state/dockpanel/history/<容器名>/` 保存上一版本。快照含环境变量，目录和文件按私有权限保存。

断电或执行器被强行终止时，任务可能停留在中间状态。先检查 `docker ps -a` 和任务日志，旧容器可能以 `<容器名>-dp-<任务ID前8位>` 保留。完成核对后再人工恢复，勿直接重复执行更新。容器正常恢复但历史提交或清理出错时，页面会显示失败/需要处理。

上传包、任务目录及 `dockpanel-backup/*` 镜像标签暂不自动清理。确认不再需要回滚后人工清理；镜像导入会改变包内标签，回滚依赖保存的镜像 ID，不依赖原标签。

## 交付构建

在联网构建机中进入随包提供的 `shared/dockpanel` 源码目录：

```bash
docker build -t dockpanel-apps:1.0.0 .
docker save -o dockpanel-apps-1.0.0-amd64.tar dockpanel-apps:1.0.0
```

客户现场只需导入该离线镜像。基础上游版本与修改说明记录在 `UPSTREAM.md`。
