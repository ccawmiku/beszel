# 流量审计

VPS-Audit 参考提交为 `980c79ead4537a839a2b98e7923a6854cf94be0e`。采集器继续在 Linux 主机上以独立服务运行，使用原有 `CAP_NET_RAW` 进程、cBPF 过滤器和 SQLite WAL。Beszel Agent 权限维持上游默认值。桥接器读取 SQLite 聚合记录，将指定主机的结果发送至 Hub。

原仓库的该提交没有许可证声明。Beszel Personal 分发独立编写的桥接器及 SQLite 兼容适配代码。运行采集使用用户已有安装或自行取得的 VPS-Audit。服务分类目录由桥接器在部署时读取用户本地的 VPS-Audit 源码生成，目录留在设备上。源地址地理位置可用用户原有的 MMDB，在本地解析。

| VPS-Audit 功能 | Beszel Personal |
| --- | --- |
| 上传、下载、连接数与历史 | 直接保留 `traffic_buckets` 的 300 秒窗口、Unix 时间戳和计数。 |
| 主域名及未识别流量 | 主域名沿用采集端 Public Suffix List 输出。保留未识别标识，缺少窗口时保留数据间隔。 |
| 服务分类及占比 | 可从原版规则生成分类目录，保留顺序、精确域名规则、后缀规则和类别。 |
| 子域名、ECH 与最近记录 | 通过 `--include-subdomains` 导入与上报。ECH 字段仅表示观察到扩展。 |
| 来源统计 | 通过 `--sources pseudonym` 或 `--sources address` 启用。保留入站端口、方向计数、连接数和最近活动。 |
| 来源地理分布 | 通过 `--geoip` 使用本地 MMDB。在聚合时按来源去重，保留未定位的来源。 |
| 采集诊断 | 通过 `--collector-url` 获取 loopback API 的有限状态和丢包计数。 |
| 入站 IP 屏蔽与实际拦截命中 | 使用 VPS-Audit 原有可选 nftables 服务及受保护的本地控制页面。桥接器没有防火墙写权限。 |
| IPv4、网卡、TCP 端口、保留期限、GeoIP 和采集预算设置 | 继续由原采集器配置，可从环境文件导出已识别的设置。 |

原采集器默认保留主域名与来源 90 天，子域名 48 小时。在导入前核对 Hub 保留窗口，使其覆盖预期历史。Hub 可通过 `BESZEL_PERSONAL_TRAFFIC_RETENTION_DAYS` 设置模块期限，通过 `BESZEL_PERSONAL_TRAFFIC_SUBDOMAIN_RETENTION_HOURS` 设置子域名期限（默认 48 小时，受模块期限约束）。源数据保留在采集器，包括最近访问细节与已存在的防火墙策略。导入文件包含聚合域名与来源，须和 Beszel 备份采用同等级别的访问控制。

VPS-Audit 主域名出站统计为主动发起的 IPv4 TCP 80/443 负载估算。入站来源上传表示客户端向 VPS 发送的 TCP 负载，下载表示 VPS 向客户端发送的 TCP 负载，包含重传。来源统计仅在采集器设有直接 TCP 入站端口时可用，反代与 NAT 会改变网卡可观察的对端地址。Hub 各视图按这两个方向口径分别聚合。

## 持续同步

在 Hub 设置 `BESZEL_PERSONAL_TRAFFIC_TOKEN` 和 `BESZEL_PERSONAL_TRAFFIC_SYSTEMS`。令牌应随机生成，至少 32 字节。系统列表为可写入流量记录的 Beszel 主机 ID。桥接器不需要 Beszel 用户密码。使用 HTTPS 连接 Hub，或在同机测试中使用 loopback HTTP。

在采集器所在主机安装 Python 3.11 或以上版本。将 `extensions/traffic` 的 Python 文件安装在 `/usr/local/libexec/beszel-personal/traffic`，由管理员控制写权限。将示例配置复制为 `/etc/beszel-traffic.env` 并填写 Hub URL 和系统 ID。通过 `/etc/beszel-traffic.token` 注入与 Hub 一致的令牌，权限设为 `0600`。示例 systemd 服务通过 `LoadCredential` 读取令牌，由独立的状态目录保存同步水位。

安装 `extensions/traffic/systemd` 中的服务和定时器后，使用 `systemctl enable --now beszel-traffic.timer`。可用 `systemctl start beszel-traffic.service` 手动同步一次。若采集器修改了 SQLite 路径、服务用户或 loopback 端口，通过 systemd drop-in 同步调整命令与只读访问路径。示例与 VPS-Audit 的私有数据目录使用同一 Unix 用户，服务沙箱将采集器目录挂为只读并清空进程 capabilities。若部署已有细粒度 ACL，可使用单独的桥接服务用户并授予数据库、WAL 与 SHM 的读取权限。

桥接器默认仅发送主域名聚合；源地址与完整访问域名均需显式启用。若需要来源分布，建议选用 `--sources pseudonym --pseudonym-key-file /path/to/key`。密钥须至少 32 字节且持续保留，轮换会改变来源身份。需要原始来源 IPv4 的部署可改用 `--sources address`。要启用地区统计，额外安装 Python `maxminddb`（Apache-2.0）并提供 `--geoip` 路径。该路径和数据库文件只在桥接器本地读取。

生成原版服务分类目录后，在同步与迁移命令添加 `--catalog`。

```sh
python3 extensions/traffic/bridge.py catalog \
  --source /path/to/VPS-Audit/src/collector/domain.rs \
  --output /secure-backup/vps-audit-catalog.json
```

同步每次读取已关闭窗口，默认回放最近 20 分钟以纳入延迟计数，并在 Hub 按系统、统计维度和窗口时间替换旧值。应用水位保存于私有本地状态文件。Hub 不可用时，采集器照常写入 SQLite。下次运行从最后确认的水位继续，源采集器已过保留期的数据仍受原保留规则约束。关闭桥接器可以禁用 Hub 同步，VPS-Audit 采集器可独立启停。

## 迁移已有 SQLite

先做 Hub 备份并停止这台设备的持续同步，确认目标 Beszel 系统 ID 与原采集机对应。将下列路径替换为私有备份目录及实际设置。备份通过 SQLite Backup API 复制一致性快照，包含已经写入 WAL 的数据。可用 `--config` 配合 `--config-output` 导出已识别的 `VLESS_AUDIT_*` 配置，后续在原采集器恢复这些设置。GeoIP 数据库、采集器本地防火墙配置与 Cloudflare Access 设置由各原部署方管理，备份时应和 SQLite 快照一起记录。

```sh
umask 077
python3 extensions/traffic/bridge.py snapshot \
  --db /var/lib/vless-audit/audit.db \
  --output /secure-backup/audit.sqlite \
  --config /etc/vless-audit.env \
  --config-output /secure-backup/audit.env
python3 extensions/traffic/bridge.py migrate \
  --db /secure-backup/audit.sqlite --dry-run \
  --include-subdomains --sources address
```

Dry-run 无需访问 Hub，报告识别到的表布局、分类型行数、按方向计数之和、缺失字段数和时间边界。历史导入若需保留原始来源标识，使用 `--sources address`。若 Hub 只需关联同一来源，使用 `--sources pseudonym` 及同一份密钥。初版只有域名和近期明细，旧来源表仅有连接数，新来源表另含上传/下载字节数。未升级的来源历史缺少字节时使用空值；VPS-Audit 自身升级写入的旧行默认零值没有版本时间信息，迁移会按库内数据原样保留。

将快照与配置选项确定后执行导入。`--from` 和 `--until` 可限制范围，两者使用整除 300 的 Unix 秒，结束点为开区间。仅导入历史已关闭窗口时，可显式传入对应的结束时间。将 Hub 令牌路径放入 `BESZEL_PERSONAL_TRAFFIC_TOKEN_FILE`，用相同的可选 GeoIP、分类、来源及子域名设置重复 dry-run 和迁移。

```sh
python3 extensions/traffic/bridge.py migrate \
  --db /secure-backup/audit.sqlite \
  --hub https://beszel.example.invalid --system-id REPLACE_SYSTEM_ID \
  --state /secure-backup/traffic-import.json \
  --include-subdomains --sources address
```

每批最多 200 条并要求 Hub 确认完整接收。重新运行相同命令时核对快照摘要与迁移范围，然后从最后确认批次继续。源文件一直保留。迁移结束后，比较 Hub 同时间范围的上传、下载及连接数与 dry-run 报告。随后开启持续同步，新写入的数据会刷新最近窗口。若需回滚，先暂停桥接器，然后通过 Beszel 的备份还原恢复导入前 Hub。由于还原也会恢复同一 Hub 数据库的其它记录，操作前应核对该段时间发生的其它写入。

## 故障排查

- 上报返回 401 时，核对两端配置的令牌以及 Hub 是否重启加载。返回 400 时，核对系统 ID 在 Hub 中存在并列入模块可写入系统列表。
- 采集在线状态为「未采集」时，检查是否提供 `--collector-url`，或 loopback API 返回的状态是否正常。数据查询按已有窗口聚合，缺失窗口保持空缺。
- 读取 WAL 失败时，确认采集器正在运行，且桥接服务在其命名空间中可访问 SQLite 主文件及已存在的 WAL/SHM 文件。
- 导入中断时，使用同一份 SQLite 快照、状态文件和选项重试。改变备份或选择范围时创建新的状态文件。
- 流量保留和采集丢包受 VPS-Audit 配置与采集器资源限制影响。浏览器页面只显示已经汇报的聚合结果，具体捕获接口状态留在源采集器。
