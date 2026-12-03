# Beszel Personal

在 Beszel 原有导航增加四个独立页面。首页、系统表与原始 Agent 通信沿用 Beszel。每个模块由独立凭据开启，在 Hub 内使用模块专属接口、记录与保留计划。扩展页面仅向 Beszel 管理员开放。

| 组件 | 角色 |
| --- | --- |
| Beszel Hub / PocketBase | 原有系统管理、数据库。新增独立时序表、配置修订表、聚合 API 和四个页面。 |
| Beszel Agent | 沿用系统采集与 WebSocket/SSH。本项目未扩大 Agent 权限。 |
| 更新采集器与 Cloudflare Worker | 从既有 Beszel 接口复用包与容器数据。原 Worker 保持 KV、简报和告警权威。按需将同一批数据镜像至 Hub。 |
| TLS 探针与 Cloudflare Worker | 原探针与公网探测继续运行。独立只读导出令牌与桥接器传输允许的遥测。 |
| VPS-Audit Rust 采集器 | 原主机的独立 Linux 捕获进程。Python 适配器只读聚合 SQLite，无需抓包权限，默认禁用来源 IP 与子域输出。 |
| UptimeFlare Worker / D1 / Durable Objects | 由 Worker 独立执行外部探测、状态页和通知。Hub 管理配置版本，Worker 回拉并持有最后有效配置。 |

## 安装和模块配置

1. 按 [Beszel 上游方式](https://github.com/henrygd/beszel/tree/v0.21.2)准备 Hub 数据目录和反向代理。生产流量以 HTTPS 访问。使用现有 Agent 或同一构建的 Agent。
2. 将 [Hub 配置示例](../../extensions/deploy/hub.env.example)复制到本地安全目录，生成每模块独立的 32 字节以上秘密。用服务管理器或受保护环境变量注入。不要在 Git、命令历史、日志或容器构建参数中放真实令牌。
3. 安装对应适配器并核对源与目的版本。现有源部署保持独立。模块关闭可取消该 Hub 环境变量并重启，且关闭相应桥接计划。如果仍需原边缘告警，保留源 Worker 定时任务。
4. 开启流量审计前，必须在 `BESZEL_PERSONAL_TRAFFIC_SYSTEMS` 配置允许的 Beszel 系统 ID。其他模块也支持 `BESZEL_PERSONAL_<MODULE>_SYSTEMS` 可选允许列表，设置后只接受列出的已存在 ID。无主机数据会被明确拒绝，软件更新需要传输全局 Dependabot 和心跳时，请留空该允许列表。
5. 核对管理员的页面、更新时间和事件。普通用户继续按 Beszel 原权限访问已有功能。

软件更新、TLS 监控和流量审计首页按设备显示模块状态及最近检查时间。点击设备进入该设备的详情。软件更新的 Dependabot 等跨设备记录可从「全局记录」打开。未关联 Beszel 系统的旧软件更新记录和 TLS 探针仍按来源分组，设备与各模块的健康状态分别计算。

[软件更新](updates.md) · [TLS 监控](tls.md) · [流量审计](traffic.md) · [可用性监控](uptime.md) · [迁移矩阵](migration-matrix.md)

## 构建和容器

需要 Go 1.27.3 或同分支较新修订、Node 24、npm、Python 3.11+、jq 和 Docker。Linux Agent 如需上游 NVML 变体，继续使用上游 glibc/NVIDIA 构建参数和镜像；默认 Personal 产物使用标准静态构建配置。

```sh
npm ci --prefix internal/site --no-audit
npm run build --prefix internal/site
extensions/deploy/build-binaries.sh build/personal linux amd64
docker build --target hub -f extensions/deploy/Dockerfile -t beszel-personal-hub:local build/personal
docker build --target agent -f extensions/deploy/Dockerfile -t beszel-personal-agent:local build/personal
```

Docker Compose 示例在 `extensions/deploy/compose.yaml`。将本机的 `hub.env` 与可选 `agent.env` 放在 Compose 同目录，以 0600 保存。默认只在本机 8090 暴露 Hub。用 `docker compose up -d` 启动 Hub，只有配置 Agent 后才启用 `--profile agent`。使用 HTTPS 反向代理并按原 Beszel 配置 WebSocket。

每份构建用源提交前缀和上游版本标识。二进制附 `BUILD.json`、`SHA256SUMS`，Linux 容器可从 OCI/镜像打包文件载入。Hub 与 Agent 命令仍显示 Beszel 兼容版本。CI 在分支和 PR 上运行验证，`personal-*` tag 可生成带检查和可审阅附件的草稿发行版。

## Beszel 数据升级与回滚

先停写，在停机窗口备份旧部署的完整 Hub 数据目录、外部挂载配置和秘密注入设置。以下命令针对实际 PocketBase SQLite 执行预检、备份和计数校验：

```sh
python3 extensions/deploy/snapshot-hub.py /secure/beszel_data --dry-run
python3 extensions/deploy/snapshot-hub.py /secure/beszel_data /secure/backup-before-personal
```

工具读取 SQLite 在线备份接口，在已停止的 Hub 上使用可以保证多数据库和配置文件对应相同时间点。它生成 SHA-256 清单，保留原数据库和外部数据；仍需另存未放在数据目录内的文件。用隔离副本启动新 Hub 由 PocketBase 执行增量迁移，确认账号、主机和本地历史一致。切换后先做只读观察和桥接 dry-run，再开启定时上报。

组件历史导入前先提高相应保留周期，防止回填超过配置期限后被正常清理。先在隔离 Hub 验证条数、样本时间、单位、绑定主机和缺测情形，再从已校验的备份导入。导入错误需回滚时，先停桥接器和 Hub，保留失败数据目录供核对，切回旧二进制及其已验证的整个备份。独立告警系统可保持在线。仅恢复 Hub 数据不会撤销 Worker 已应用的配置，见可用性文档的单调版本回滚说明。

## API 和故障排查

- `POST /api/personal/v1/{updates,tls,traffic,uptime}/observations` 使用模块 Bearer 令牌。最多 250 条 / 2 MiB，`version:1`，每条包含 `key`、`observedAt`（RFC3339）、`label`、`status`、`details`，可带 Beszel `systemId`。所有条目在同一事务写入，重复重放返回同等确认数量。
- 同一模块、主机、序列键和时间戳是同一条测量。迟到的流量统计可以更新该测量，不影响其他条目。Uptime 回填的轻量数据保留已在 Hub 内存在的完整记录。
- 管理 API 用 PocketBase 用户身份和管理员角色。只读令牌无法上报，机器令牌不能读取遥测或写配置。Uptime 机器令牌也可读取自己的配置。所有可用性配置和观测接口都使用 `/api/personal/v1/uptime/` 前缀。
- 401 时检查令牌、反代是否透传 Authorization 和请求是否走 HTTPS。403 时检查 Beszel 用户角色。404 时检查模块已启用、部署路径或系统 ID。无采样窗口显示缺失，真实零值显示数值 0。过期由各模块预期刷新周期计算，不改变主机在线状态。
- 模拟回归用 `extensions/ci/verify.sh`、`extensions/ci/visual.sh`。没有 Chromium 时后者使用 Playwright 下载。独立 TLS Worker 原上游测试需在授权源 checkout 运行。

[上游同步与许可](upstreams.md)
