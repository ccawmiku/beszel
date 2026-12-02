# 上游同步与许可

[upstreams.json](upstreams.json) 固定可回溯基线。[迁移矩阵](migration-matrix.md) 记录各来源源码修订。Beszel 核心改动集中在 API 注册、页面导航、启动元数据和增量迁移。适配器、测试及上游 Worker 分别位于 `extensions/`，Hub 自有代码位于 `internal/personal/`。

## 同步流程

`personal-upstream.yml` 每周及手动检查 GitHub 稳定 Releases，生成独立工作分支。Beszel 通过原历史 merge。UptimeFlare 按映射表将新版本与固定上游及本地代码进行三方比较。未映射的前端、配置、部署或 Worker 文件变化、删除和合并冲突均需人工处理。UptimeFlare 没有稳定发布时保留现有提交。测试阶段检查迁移时间戳冲突、权限与 API、桥接迁移、核心回归、视觉截图及所选平台构建。生成报告后才推送分支和创建到当前个人仓库的草稿 PR。

在 GitHub 仓库设置中需要允许 Actions 创建 PR，且目标分支允许同步分支写入。工作流没有合并操作。若 GitHub 的默认 token 无法触发普通 PR 检查，请从草稿 PR 触发仓库的检查工作流或委托最小权限的集成令牌。人工解冲突后重跑测试，并检查报告的数据库、API 及界面变更。不得通过更新 SHA 来跳过未移植功能。

## 许可记录

- Beszel 和本仓新写的 Go、TypeScript、脚本适配器以仓库 MIT 许可证发布，保留上游文件的许可和声明。
- `extensions/uptime` 内的上游源码和修改遵循目录内 Apache-2.0 许可。Worker 三个主路径与 D1 schema、状态类型和图标源自 UptimeFlare。个人分支的部署参数和真实配置未进入仓库。
- 软件更新上报适配器及简报脱敏代码是新增实现。原 Worker 的 `package.json` 声明 ISC，源仓库未发现覆盖全部组件的 LICENSE。原采集器和部署仓库由用户另行取得。
- TLS 和 VPS-Audit 源码未发现统一许可。随本仓交付的是用于授权源的补丁和独立适配器，原采集器通过自己的部署流程提供。
- Hub npm 和 Go 的版本锁定由上游锁文件延续。Worker 的生产依赖 `p-limit` 与 `zod` 由其 npm 锁文件锁定，采用 MIT。使用实际安装树的第三方许可证和发布镜像 SBOM 核对传递依赖。
