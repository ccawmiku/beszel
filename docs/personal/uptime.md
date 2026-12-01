# 可用性监控

## 上游与个人迁移

基于 UptimeFlare 的 `8035521268a54222959eaf720c82f530e755b6bb`。该项目没有稳定 Releases 或 tags。监测、地区代理、通知与压缩 D1 格式源自这一提交。复用代码按本目录 Apache-2.0 许可发布。个人分支共同祖先为 `a5670e51cbc167bf3610fce4d3389dd00141d729`。个人分支的配置、D1、隐私脱敏、延迟保留与部署方式作为迁移参考。

| 能力 | 运行位置 |
| --- | --- |
| HTTP(S)、TCP、自定义请求、响应码、关键字与超时 | Worker 保留上游探测逻辑。TCP 目标为 `host:port` 或 `[IPv6]:port`，也接受 `tcp://` 前缀。 |
| 地区探测 | Worker 保留 RemoteChecker、HTTP 代理和 Globalping 路由及回退选项。 |
| Webhook、通知宽限期、恢复、排除 ID | Worker 保留上游通知逻辑。维护窗口期间继续探测并静音 Webhook，已暂停目标跳过探测。 |
| 状态、历史延迟、可用率、事件、维护 | Worker 将探测写入独立 D1。Hub 拉取配置的结果及观测由 Worker 回传，在 Beszel 菜单查看。 |
| 公共状态页、徽章和访问保护 | Worker 在 `/`、`/incidents`、`/api/data`、`/api/badge`、`/api/history` 提供独立页面及接口。Basic 认证可以覆盖这些路由。目标值和原始失败详情从公开数据中移除。 |
| TypeScript 回调 | 上游支持任意回调代码。迁移工具会明确拒绝包含回调的旧配置，需人工审阅回调后在 Worker 源码中接入。 |

独立状态页保留状态、趋势、事件、可用率和维护能力，使用轻量 Worker 渲染。上游 Next.js 的逐组件交互、原 `/api/data` 返回结构及自定义 HTML 页脚需要迁移。页脚输出纯文本。继续消费原状态页 JSON 的客户端需接入新响应结构。外部监控代理部署及地区实际路由需在预生产验证。个人配置文件和真实 Worker Secret 均留在用户自己的环境。

## 部署

1. 在 Hub 运行环境设置独立的 `BESZEL_PERSONAL_UPTIME_TOKEN`（至少 32 字节）。按需配置记录保留天数。Worker 的 `BESZEL_UPTIME_TOKEN` 使用同一值。
2. 从 `extensions/uptime/worker` 执行 `npm ci`、`npm run check`、`npm test` 和 `npm run build`。最后一步只执行 Wrangler dry-run，将包写入 `dist/`。
3. 为独立测试 Worker 配置 D1 的 ID 与 HTTPS `BESZEL_HUB_URL`。创建 D1 后使用 `init.sql` 初始化，迁移已有数据时先完成下文的校验和备份。
4. 用 Wrangler Secret 注入 `BESZEL_UPTIME_TOKEN`、`BESZEL_UPTIME_SECRETS`（JSON 字符串字典）和可选的 `STATUS_PAGE_PASSWORD`（`用户名:密码`）。这些值保留在运行时。
5. 在 Hub 的「可用性监控 → 配置」发布目标，然后在测试租户部署 Worker，确认同步版本和实际探测。首次无已应用配置时，Worker 没有目标可运行。验证后再按现有变更流程切换生产 Cron 和通知路由。

Hub 是唯一的运行配置来源。Worker 每次 Cron 尝试通过 HTTPS 读取新版本，将验证通过且单调递增的版本存入 D1。网络失败、Hub 返回错误、旧版本、无效配置或引用无法解析时，已有有效版本继续探测。Hub 的回滚把旧内容发布成更高版本。Worker 先执行探测与告警，之后回报同步状态和观测。Hub 故障恢复后以 D1 留存数据重放，游标仅在批次成功后更新，每批以稳定键去重。D1 写入冷却（默认 3 分钟）适用于平稳期间，Hub 不在线时，未持久化的采样会形成间隔。保留每分钟采样可将 `kvWriteCooldownMinutes` 设为 1，并核对 D1 写入量和账户配额。

配置示例使用测试域名，部署时建议目标也使用引用：

```json
{
  "monitors": [
    {"id": "web", "name": "Example", "method": "GET", "target": "${secret:TARGET}", "expectedCodes": [200]}
  ],
  "notificationRef": "NOTIFICATION",
  "kvWriteCooldownMinutes": 3,
  "latencyRetentionHours": 720
}
```

`notificationRef` 对应 Worker 字典内含完整通知对象的 JSON 字符串。也可内联非敏感通知设置并给 URL、凭据 Header 使用 `${secret:NAME}`。标准 D1 配置只保存这些引用。HTTP 请求体、关键字和代理包含敏感内容时也应当使用引用。

## D1、KV 和配置迁移

保留监控 ID，旧历史才能与目标关联。本地执行以下步骤，先迁移清洗过的副本。

```sh
python3 extensions/uptime/tools/migrate_state.py inspect /secure/old-d1.sql
python3 extensions/uptime/tools/migrate_state.py import /secure/old-d1.sql /secure/new.sqlite --dry-run
python3 extensions/uptime/tools/migrate_state.py import /secure/old-d1.sql /secure/new.sqlite --backup /secure/new-before.sqlite
python3 extensions/uptime/tools/migrate_state.py d1-sql /secure/new.sqlite /secure/import-d1.sql
```

工具识别 D1 SQLite、D1 SQL 导出、新旧 KV JSON 及分段版本，校验记录顺序、并行列、压缩延迟和完整性，输出各类记录计数与 SHA-256。SQLite 快照写入用事务，重复摘要返回已导入。备份和生成 SQL 文件权限为 0600。恢复时使用 `rollback DEST BACKUP --applied-sha <本次导入摘要>`，只有目标快照仍与本次导入匹配才允许恢复。生产 D1 应记录执行前的书签并保留原 D1，先把导出 SQL 应用于测试 D1 验证。旧错误文本保存在 D1 历史，Hub 和公开状态页发布脱敏状态。

旧配置是可执行 TypeScript，仅用相同用户可信源码运行下面的转换。从 `extensions/uptime/worker` 运行：

```sh
node tools/export-config.mjs /secure/old/uptime.config.ts /secure/uptime-export --personal --dry-run
node tools/export-config.mjs /secure/old/uptime.config.ts /secure/uptime-export --personal
```

转换输出 `config.json`、`worker-secrets.json` 和适用的状态页口令文件。仅将 `config.json` 提交给 Hub，Secret 文件由授权管理员注入 Worker。原私有配置中的通知 endpoint、代理、目标、请求头及过滤值随 Secret 迁移。

## 排查

- Worker 版本显示 0 时检查首次同步、访问域、Cloudflare Secret、D1 初始化及 Hub 地址。
- Worker 显示旧版本时检查最近同步状态。取消受影响修订应在 Hub 选择上一版本回滚，Worker 会取得新的版本号。
- 状态页正常但 Hub 数据过期时检查 Worker 到 Hub 的 TLS、反代路径和机器凭据。旧数据在 D1 仍可继续用于独立状态页。
- 迁移的记录缺少监控名称时核对 ID 是否与发布配置匹配。保持同一 ID 能保留历史，重用旧 ID 会延续旧事件。
