# 软件更新

功能基准为私有仓库 `ccawmiku/beszel-updates-pages` 的 `efe2544f628c891d8d0a8f85bcce2624c19805b2`。核对过采集器、Worker 路由、差异逻辑、Durable Object、旧 Pages 脚本、测试与部署入口。源仓库未声明许可证。部署时从有权访问的本地 Git checkout 组装，原仓库远程设置、个人域名及 Worker 绑定信息不进入 Beszel 产物。

| 要求 | 来源入口和数据 | Beszel Personal 对应及验收 |
| --- | --- | --- |
| 系统软件包及安全覆盖 | `collect_packages`，Beszel 包更新列表、`info.pu`、包组、重启提示 | 重用原采集器。Hub 接收包、包组及采集状态。验证未知安全性、检查失败和真实零值。 |
| Docker 版本、OCI、Revision、 digest、健康 | `enrich_container`、`dedup_containers`、`collect_local_docker_meta` | 保留按主机去重及从 Beszel 获取镜像详情。Hub 显示版本与健康，有详细字段。 |
| Engine、Compose、路由器组件 | `collect_local_docker_meta`、`components` | 保留原采集位置和权限，向 Hub 上报组件和来源。 |
| GitHub Release 比较及安全、重大、Breaking | `fetch_github_release`、`compare_versions`、ETag 缓存 | 保留原算法与缓存。Hub 展示更新类型、风险和未知比较结果。 |
| Dependabot Alerts 与 PR | `collect_github_repos`，GitHub scoped PAT | 保留采集授权。Hub 展示未解决的人机依赖待办，区分不完整结果。 |
| 数据过滤、纠正、心跳 | 原采集排除 Windows，基于 `generated_at` 和 `expected_refresh_hours` 的边缘时钟 | 保留源过滤，Hub 报告采集时间和源检查时间。边缘 Cron 可独立检测中断。 |
| 版本历史 | `snapshot:latest` 和 `diffs:recent`，后者最多 20 条发生变化的批次 | 读取真实的快照和差异，每批按独立条目迁移。新采集持续写入 Hub 历史。 |
| 告警去重、静音、免打扰、延迟与补发 | `config:dnd`、`AlertQueueDO`、Bark、Cron，旧数据存在 KV | 原 Worker 仍是告警权威。保留原绑定时队列和发送状态持续有效。定期镜像静音与待发送状态。 |
| AI 决策简报和访问保护 | `brief:latest`，兼容 `/brief/<TOKEN>/brief.json` 和 `report.html`，管理员入口受 Cloudflare Access 保护 | 保留路由及基本 JSON 形状。展示前施加允许列表与确定性假名投影，并测试历史、嵌套对象和自由文本的泄露。 |
| 旧 Pages | `sync.py`、`admin.py`、`run-scheduled.ps1` 创建静态受保护的报告，已被独立 Worker 取代 | 当前可访问的动态报告由 Worker 保持。旧 Pages 部署物可留作归档。 |

## 部署

现有更新采集器保留在原机器上，以 Python 3.10 及以上版本运行。Beszel 用户须为 `readonly`，并仅共享计划采集的系统。只在需要本机 Docker、镜像摘要及路由器组件时赋予原采集位置相应访问权限。原采集脚本向 Hub 查询包更新和容器详情，桥接层复用同一次包查询结果获取单包版本。边缘 Worker 与 Hub 都关闭时，停止采集器调度。只关闭 Hub 数据上报时，可继续运行原采集命令维持独立告警。

1. 对原更新仓库使用上述固定提交。保留原配置为权限 `0600` 的运行时 JSON，其中包括原 Beszel 只读账号、别名及路由器归属、GitHub 仓库配置、受限 PAT、Worker 写入地址和令牌。
2. 在 Hub 启用软件更新模块，设置独立的 `BESZEL_PERSONAL_UPDATES_TOKEN`。此令牌不得同时作用户、Cloudflare 或 GitHub 凭据。模块包含主机无关的心跳及 Dependabot 条目。启用按机器上报范围限制时也须允许这类条目。
3. 以下命令通过原 Worker 和 Hub 两个独立通道共享一次采集。将其加入原采集调度以替换原采集命令。使用服务管理器注入环境，状态目录需为 `0700`。

```sh
python3 extensions/updates/bridge.py \
  --source /path/to/authorized/updates-source \
  --config /path/to/private/update-collector.json \
  --state-dir /path/to/private/updates-state
```

| 变量 | 使用者 | 用途 |
| --- | --- | --- |
| `BESZEL_UPDATES_HUB_URL` | 桥接及导入 | Hub 基础 URL。允许 HTTPS 和本机回环 HTTP |
| `BESZEL_UPDATES_SOURCE_URL` | 可选，桥接 | 原采集使用的 Beszel 基础 URL，默认使用 Hub URL |
| `BESZEL_PERSONAL_UPDATES_TOKEN` | Hub 与桥接及导入 | 仅限软件更新上报 |
| `BESZEL_UPDATES_STATE_TOKEN` | 可选，桥接 | 独立读边缘告警状态，用于 Hub 上的静音和通知状态 |
| `PERSONAL_STATE_TOKEN` | Worker Secret | 与桥接的状态读令牌配对 |
| `BRIEF_PSEUDONYM_KEY` | Worker Secret | 独立随机密钥，稳定生成假名。未配置时假名随 Worker 实例变化 |
| `BRIEF_PUBLIC_IDENTIFIERS` | 可选，Worker | 确认可公开的项目或包名的 JSON 数组。默认全部改用假名，保留可公开的软件版本 |
| `BESZEL_UPDATES_CF_ACCOUNT`、`BESZEL_UPDATES_CF_NAMESPACE`、`BESZEL_UPDATES_CF_KV_READ_TOKEN` | KV 导出工具 | 现有指定更新 KV 的临时只读凭据 |

`--dry-run` 进行采集和数据验证并保存本地 Release 缓存，跳过边缘写入和 Hub 上报。Hub 连接故障时，边缘写入独立运行，尚未确认的批次保存在本地 `bridge.sqlite3`。下一轮自动重试，也可以使用 `--retry-only` 无需再次执行采集。定期监视磁盘空间和重试堆积。可从源 Worker 查看实际 Bark 发送与恢复状态。系统包、镜像及主机原始检查时间出现在详情中，采集器通路的过期由独立心跳判断。

## 边缘构建

组装脚本使用固定提交的原 Worker、包锁和 Durable Object 类，附加严格的 brief 投影与受限的状态读取。旧 AI 路由及 JSON 字段结构继续可用。真实别名、未批准的私有仓库名、发布说明自由文本和依赖 PR 标题改用假名或移除。依赖主机名、说明原文或自定义版本标签的 AI 任务需要迁移到假名与安全、重大更新字段。如需准确识别公开软件，在 `BRIEF_PUBLIC_IDENTIFIERS` 使用显式名单。

```sh
python3 extensions/updates/prepare-edge.py \
  /path/to/authorized/updates-source /path/to/private/staged-updates-worker \
  --wrangler-config /path/to/private/wrangler.jsonc
cd /path/to/private/staged-updates-worker
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

部署时复用旧 Worker 名称、KV 命名空间、Durable Object 类与命名空间、正式域名、Cron 和 Access 配置。保留已经配置的 `INGEST_TOKEN`、`BRIEF_TOKEN`、`ADMIN_TOKEN` 与 `BARK_URL`，仅通过受保护的部署环境提供新增机密。将测试后的新版本部署到该 Worker 时，线上 KV、队列租约、未发送通知、去重记录与每日摘要状态原位保留。组装目录和原配置应留在私有构建环境。

## 历史数据和配置导入

1. 通过 Hub 的 PocketBase 备份功能先制作并校验数据库备份。复制原更新采集配置到受限备份目录。导入前提高 Hub 软件更新历史保留期，确保覆盖计划导入的时间范围。
2. 用临时只读 KV 令牌执行 `python3 extensions/updates/export-kv.py /path/to/private/update-kv.json`。工具读取 `snapshot:latest`、`diffs:recent`、`config:dnd`、`brief:latest`、`alerts:pending`、`alerts:notified`、`status:meta` 中实际存在的 JSON。KV 没有跨键一致快照，宜在暂停旧采集写入后导出。现有 Worker 复用原绑定时，无需向边缘重写 KV 或通知队列。
3. 验证输入，不写入 Hub。

```sh
python3 extensions/updates/migrate.py /path/to/private/update-kv.json \
  --system-map /path/to/private/optional-system-map.json --dry-run
```

   Worker 导出默认沿用 Beszel ID。PocketBase 主机记录如需重新映射，映射 JSON 采用旧 ID 到目标 ID 的对象。旧 Pages 的 `inventory.json` 使用同一命令，必须提供旧主机名到目标 ID 的映射。旧 Pages 和 Worker 虽都标注 `schema_version: 1`，导入器据实际结构分辨。无法关联的旧差异仍保留事件时间、版本、别名和变化类型。
4. 移除 `--dry-run`，添加 `--state-dir /path/to/private/updates-import`。导入器对源副本按 SHA-256 校验、逐批检查 Hub 接收数量、保存每个批次的完成标记。同一目标及映射重新执行时跳过已确认批次，Hub 对已送达但响应丢失的批次按稳定主键覆盖。导入器在目标提交后仍保留源和检查点。
5. 验证 Hub 列表及历史条目总数和旧版本。回滚时暂停该桥接调度，用步骤 1 的备份恢复 Hub。回滚边缘代码时使用原 Worker 版本，由于数据绑定及 schema 一致，保留当前队列。旧简报可能含未经投影的自由文本，恢复原边缘版本时保护旧 AI 入口。

KV 导出及 Hub 导入不会拷贝活跃 Durable Object 的 SQLite 队列到另一命名空间。必须复用现有命名空间才能原位保留通知去重、发送租约及摘要状态。若业务需要跨账号搬迁该队列，现有实现仅涵盖旧版 KV 队列，可在授权环境由原 Worker 执行其已有的 KV 到 Durable Object 迁移。旧告警配置和原始简报存于可校验 KV 备份，活跃配置继续由受 Access 保护的现有 Worker 管理。

## 验证

```sh
python3 -m unittest discover -s extensions/updates -p 'test_*.py'
node --test extensions/updates/test-brief.mjs
```

自动化覆盖本地模拟 Hub、Bearer 授权、提交计数、Hub 中断、独立边缘写入、重试、数据消失、真实零值、Worker KV 恢复、旧 Pages 识别和简报字段泄露。原采集器和 Worker 测试使用原私有 checkout 中的测试及模拟请求。组装版本强化了报告测试，要求敏感输入在 JSON 和 HTML 中完全不可见，同时保留 CSP 检查。
