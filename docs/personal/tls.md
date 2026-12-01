# TLS 监控

TLS 监控对接同一套 SNI Watchdog。节点权限、探测准确性和告警状态保留在现有部署。Beszel Hub 接收只读观测，管理系统关联和历史查询。探针继续使用现有独立 Python/OpenSSL 进程，可以检查本机 systemd 服务、TCP 443、TLS 证书、HTTP/2、OCSP Stapling 和 TLS 握手记录，无需扩大 Beszel Agent 权限。

## 来源与对应功能

基准为 `ccawmiku/sni-watchdog` 提交 `28eafe721421e9221d41e3a9d430ba407ff32889`。基准没有许可证文件。集成包提供可应用到原私有仓库的接口补丁和独立编写的标准库桥接程序。部署沿用用户已有的私有 checkout、依赖锁文件和运行配置。

| 原功能 | 部署位置与 Hub 对应 |
| --- | --- |
| 多节点、主目标、备选目标、节点启停和阈值编辑 | Worker Durable Objects 继续保存配置，原管理页继续编辑。Hub 根据导出的配置显示节点及目标，支持映射到已有 Beszel 主机。 |
| DNS 地址与耗时、TCP 耗时、TLS 握手、证书有效期、TLS 协议、ALPN、OCSP 和记录字节数 | 原探针继续采集。Hub 的探针目标观测保留指标单位和原始空值。 |
| HTTP 结果、重定向和 CDN 指纹变化 | 原探针和 Worker 沿用原检查与指纹基线。Hub 分别接收探针和公网观测及诊断原因。 |
| Xray 服务、版本、本机 443 监听和探针心跳 | 原探针继续采集。Hub 节点观测显示服务、心跳及过期判定，状态独立于 Beszel 主机连接状态。 |
| Cloudflare 公网 DNS/HTTPS 检查 | 原 Worker Cron 持续独立运行，Hub 接收实际公网采样的结果。 |
| 连续失败、恢复、去重、冷却、Bark 重试及通知状态 | 原 Worker 发布通知，原 Durable Object 保存连续失败计数和通知队列。Hub 观测保留来源事件、发送状态及重试时间用于查询。 |
| 探针配置缓存 | 原探针继续使用兼容的 Worker targets API 和本地缓存。 |
| 历史 | Hub 累积每次拉取可见的探针、公网与事件记录。可导入原 Cron KV 快照、管理快照以及带版本的机器快照。 |

Hub 与 Worker 的通信中断时，Worker 会照常按 Cron 检查主目标，并发送或重试 Bark 告警。远端探针仍直接联系 Worker。桥接周期恢复后，Hub 可以重新导入 Worker 当前保存的观测与事件。旧系统按节点保存最后一次探针报告、最后一次公网报告及最多 35 个事件，KV 只写 `latest-platform-snapshot`，管理接口只返回最近 50 个事件。两个拉取之间被源端覆盖的指标无法补采，故障期间从未保留的时序没有导入来源。原始 KV 快照没有观测健康投影时，导入的目标健康状态显示为未知，指标和告警状态照原值保存。

## 安装与凭据

1. 在私有 SNI Watchdog checkout 核对基准提交和本地修改，使用 `git apply --check` 检查 `extensions/tls/sni-watchdog-export.patch`，再用 `git apply` 应用。在 `worker` 中运行 `npm ci`、`npm run check`、`npm test`。实际部署继续使用原 Worker 及原 Durable Object 绑定。
2. 在 Worker 运行时注入 `BESZEL_EXPORT_TOKEN`，值为 32 个随机字节的小写十六进制。该凭据仅授权 `GET /api/beszel/v1/snapshot`。如果根域启用了 Cloudflare Access，可为该精确路径配置独立的 Bypass 应用，Worker 仍验证专用令牌。管理界面和探针路径继续各自鉴权。
3. 为 Hub TLS 模块生成另一份独立令牌，注入 Hub 和桥接进程的 `BESZEL_PERSONAL_TLS_TOKEN`。在桥接进程中同时注入 `SNI_WATCHDOG_EXPORT_TOKEN`，使用第 2 步的导出令牌。
4. 为桥接进程设置 `SNI_WATCHDOG_URL` 和 `BESZEL_PERSONAL_URL`，均使用仅含协议、域名和可选端口的 HTTPS origin。桥接拒绝转发重定向或使用环境代理。HTTP 仅允许本机回环地址。
5. 可选的系统映射文件是由 Watchdog 节点 ID 映射至 Beszel `systems` 记录 ID 的 JSON 对象。使用部署机的私有文件，运行时通过 `--system-map` 指定。无映射的节点可继续上报。

桥接程序使用 Python 3.10 及以上版本。先进行只读检查，再用外部定时器定期运行 `sync`。轮询周期可与现有探针或 Cron 的频率匹配，避免为同一节点生成过密的心跳观测。

```sh
python3 extensions/tls/bridge.py --system-map /private/watchdog-systems.json sync --dry-run
python3 extensions/tls/bridge.py --system-map /private/watchdog-systems.json sync
```

容器从 `extensions/tls` 构建，以非 root 用户运行单次同步。凭据从部署平台注入。定时器必须避免并发重复启动长时间无响应的任务。同步者只需要 HTTPS 访问 Worker 和 Hub，无需 Cloudflare 控制面、系统服务、Docker socket、探针密钥或通知密钥。

## 迁移与回滚

先冻结桥接定时器，备份 Hub 的数据目录。根据历史范围配置 `BESZEL_PERSONAL_TLS_RETENTION_DAYS`，再保存现有 `latest-platform-snapshot` 的 JSON 值或管理接口返回体，或者从已启用导出的 Worker 保存新快照。已有 Cloudflare 配置和告警继续由同一套 Durable Objects 持有，故原状态及待发告警保持生效。导入将可见配置和事件转换为 Hub 观测，导入工具无需通知服务凭据。

```sh
python3 extensions/tls/bridge.py export /private/watchdog-current.json
python3 extensions/tls/bridge.py --system-map /private/watchdog-systems.json import /private/watchdog-current.json --dry-run
python3 extensions/tls/bridge.py --system-map /private/watchdog-systems.json import /private/watchdog-current.json
```

`export` 创建一个新文件且权限为 `0600`，拒绝覆盖已有文件。备份中可能有节点地址、目标域名和历史通知内容，应限制文件访问。导入支持机器快照 v1、含 `now` 的管理快照及含 `at` 的旧 KV 快照。导入前验证结构、毫秒时间戳、来源 ID、观测大小和映射，并报告归一化 SHA-256。实际写入逐批校验 Hub 接收数量，失败后可重新运行同一文件。对多个备份按时间从早到晚导入，再恢复实时同步，避免旧的告警投递状态覆盖较新的同条事件。源文件会保留。

要撤销导入，暂停定时器并用迁移前的 Hub 备份恢复数据库。撤销线上导出时清除 Worker 专用令牌、移除对应 Access 路径例外并恢复到补丁应用之前的 Worker 代码。无需恢复探针或更改 Worker 的 Durable Object 绑定。确认导入或回滚之后再启动定时器。

## 故障排查

- `401` 检查报错来自 Worker 还是 Hub，分别检查对应的令牌与模块启用状态。导出请求若收到 Access 登录重定向，应检查精确路径的机器策略。
- `validated=0` 检查 Worker 节点注册状态。导出只读取已初始化的 Durable Objects。
- `503` 或网络超时会有限重试。用相同快照重跑可验证 Hub 恢复后收到观测。
- 缺失值为 JSON `null` 或字段缺失。TCP `0`、`certValid=false` 和 `ocspStapled=false` 保留其实际含义。
- 节点汇总、探针目标、公网目标和告警事件通过 `details.channel` 区分。事件键按节点和原告警渠道组建，原 UUID 随事件保存。探针报告、本机服务和 CDN 指纹的细节来自同一份原始报告。
