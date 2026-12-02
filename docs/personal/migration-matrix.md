# Beszel Personal 功能迁移矩阵

## 源码基线

| 项目 | 修订 | 许可与复用 |
| --- | --- | --- |
| henrygd/beszel | v0.21.2 / c97759f0ca4badc824ab0ff43f1571cc3c8f3a72 | MIT，保留上游许可 |
| lyc8503/UptimeFlare | main / 8035521268a54222959eaf720c82f530e755b6bb | Apache-2.0，无 Releases 或 tags，以固定 main 提交为回退基线 |
| ccawmiku/Uptimeflare-Personal | 04c4f7abb6720af2b75f0c7fbe60265dedbc623e | Apache-2.0，仅迁移参考 |
| ccawmiku/beszel-updates-pages | efe2544f628c891d8d0a8f85bcce2624c19805b2 | Worker 声明 ISC，整仓无 LICENSE，运行现有实例并提供独立适配 |
| ccawmiku/sni-watchdog | 28eafe721421e9221d41e3a9d430ba407ff32889 | 源码未发现许可，运行现有实例并提供适配 |
| ccawmiku/VPS-Audit | 980c79ead4537a839a2b98e7923a6854cf94be0e | 源码未发现许可，运行现有采集器并读取聚合库 |

## 持久化执行清单

- [x] 获取六个源码树并确定基线和直接复用边界。
- [x] 核对各源关键存储、运行路径、版本与直接依赖许可，记录迁移限制。
- [x] 实现 Hub 权限、上报、保留、配置版本与四个原生页面。
- [x] 实现各来源实时适配及可导出历史迁移，用测试数据核验数量与统计口径。
- [x] 用模拟服务验证上报、故障恢复、重复导入和配置回滚。
- [x] 运行上游核心测试、浏览器测试及本地性能测量。
- [ ] 完成所有 CI 矩阵平台和预生产 Cloudflare 验证。
- [x] 提供发布、部署、升级、回滚及上游同步工作流和文档。
- [x] 提交独立分支并准备 [PR 描述](pr-description.md)。
- [x] 确认可写的个人 Beszel 目标仓库并建立 [草稿 PR](https://github.com/ccawmiku/beszel/pull/1)。

## 来源到验收

| 原有功能 | 源码或数据位置 | 新系统分工与验收 |
| --- | --- | --- |
| Beszel 主机、容器、权限、Agent 与 Hub | `internal/hub`、`agent`、`internal/migrations`、`internal/site` | 保留数据库与业务路径。扩展迁移只增加独立表。禁用时首页和导航与基线一致。 |
| 软件包与容器，版本与 Dependabot | 更新项目 `collector/collect_and_push.py`、`worker/src/types.ts` | 保持原采集器对 Beszel 的复用，镜像摘要、修订、过滤、去重和安全分类由来源产生。Hub 按实际采集结果展示。 |
| 软件更新变化、静音、免打扰、通知队列、恢复、心跳 | 更新项目 `worker/src/logic.ts`、`alert-queue-do.ts`、KV | 原 Worker 继续监控和告警，避免重复发送。测试断点、延迟和关闭 Hub 时的行为。存档不改变原队列。 |
| 简报 JSON 与 HTML | 更新项目 `worker/src/index.ts` 和 `logic.ts` | 保留边缘路由与授权。用允许列表限制向 AI 暴露的字段，测试路径、地址和令牌是否泄露。 |
| TLS 远端探针及公网探测、DNS、TCP、TLS、HTTP、HTTP/2、证书、OCSP、TLS Record、CDN、本机服务 | TLS 项目 `agent/sni_probe.py`、`worker/src/network.ts` 及 `state.ts` | 保持独立探针与原测量。Hub 列表和详情验证每种探针、指标以及缺测。 |
| TLS 主备配置、配置缓存、阈值、重试、告警和恢复 | TLS 项目 `worker/src/store.ts`，KV/DO 与 Agent 缓存 | DO 与探针继续负责状态机。迁移来源实际留存的快照和事件。 |
| 域、子域、来源、上下载、分类、Geo、保留 | VPS-Audit `src/storage/sqlite.rs`、`src/geo.rs`、`src/web/server.rs` | 复用 300 秒聚合，支持历史、真实零与未知、未识别流量区分。原捕获权限留在独立采集器，默认仅出站聚合。 |
| HTTP(S)、TCP、地区、请求及成功条件、Webhook、维护、通知、状态页 | UptimeFlare `types/config.ts`、`worker/src`、`pages` 与 `middleware.ts` | 上游 Worker 和状态页继续独立服务。Hub 发布单调递增配置，Worker 保留最后一份有效配置。模拟断网与回滚。 |
| Uptime 延迟、可用率、事件、保留和个人定制 | `init.sql`、`deploy/migrate_kv.py`、个人分支差异 | 识别 D1 键结构和旧 KV，保持时间戳与数据语义。以脱敏测试数据做迁移校验。 |

各模块的实装、迁移命令、未覆盖项及测试证据记录在同目录的模块文档。

[测试与性能结果](verification.md)
