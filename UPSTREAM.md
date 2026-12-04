# DockPanel 应用更新扩展

上游：https://github.com/dogwithcats/dockpanel

固定版本：a8b22c49c6d81f62a6dc35a37bb5febffb8d799d

本地版本：dockpanel-apps:1.0.0

扩展：应用清单、SSH 流式上传、后台镜像校验、容器更新、不可变镜像 ID 备份、失败恢复、上一版本回滚、任务和审计记录。面板沿用上游登录及服务器管理。更新权限独立于容器文件管理开关，始终受登录、Origin 检查和 READ_ONLY 限制。

集成路径：每套 deploy 项目的 shared/dockpanel 为源码，shared/dockpanel_bundle.py 将清单、更新执行器和面板部署脚本写入 v6 生成包。首次部署沿用原脚本，面板更新仅作用于已存在的清单内应用。
