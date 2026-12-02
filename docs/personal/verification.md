# 验证记录

环境为 Linux x86-64、Go 1.27.4、Node 24 和 Chromium 156。测试使用临时数据库、测试令牌、loopback Hub 和模拟 Cloudflare/GitHub/探针数据。

| 范围 | 本地结果 |
| --- | --- |
| Beszel Go | 完整 `go test -tags='testing no_ui' ./...` 通过。清除工作区继承的 `NETWORK`、`LISTEN` 以避免误用云桌面的网络设置。 |
| Beszel 前端 | 74 项原有 Bun 测试通过，Lingui、TypeScript 和 Vite 构建通过。 |
| Playwright | 3 项通过，15 张截图。1440×900 与 375×812 下对照 v0.21.2 首页，检查原表格、按钮和菜单。覆盖空、80 条数据、分页、加载失败、TLS 详情、流量趋势、配置发布、中文长名称和深色窄屏。 |
| Beszel 原库升级 | 在真实 v0.21.2 Hub 创建账号和主机。关闭后用复制的数据库启动 Personal Hub，账号 ID、系统记录和配置可读取。验证 WAL 中已提交行、归档校验和、损坏库回滚。 |
| 软件更新 | 6 项迁移和桥接用例、2 项独立简报隐私用例、12 项原采集测试和 30 项组装 Worker 测试通过。分析并验证 KV、旧 Pages、边缘独立运行、队列和场景告警。公开接口测试确认删除自由文本，独立渲染检查保留相同的 HTML 转义断言。 |
| TLS | 9 项桥接用例、38 项原 Worker 用例、15 项原探针及 4 项部署脚本用例通过。验证机器导出鉴权、快照重试和保留的告警历史。 |
| 流量审计 | 7 项桥接用例及 Hub 的 SQL 聚合用例通过。模拟 463 条历史样本，Hub 已写入时模拟 HTTP 503，重试后仍为 463 条唯一记录。旧来源字节为 null，已报告零值为 0。 |
| 可用性 | 4 项 Worker 用例、3 项 SQLite/D1/KV 迁移用例和 Wrangler dry-run 通过。模拟 Hub 断网、继续探测、故障通知、恢复通知、重新上线后补报及配置回退。历史迁移核对 1 个目标、2 条事件记录（含初始标记）和 3 条延迟样本。 |
| 上游同步 | 实际查询最新稳定版。Beszel 仍为 v0.21.2，UptimeFlare 无稳定发布。无变更路径生成兼容性记录。真实新版本合并和 GitHub PR 未触发。 |

## 资源实测

一次全新临时数据目录启动，测到第一个本地 API 响应和约 200 ms 后的进程 RSS。它反映此云工作区和当时的并发负载。

| 进程 | 就绪时间 | 空载 RSS |
| --- | ---: | ---: |
| Beszel v0.21.2 | 546 ms | 34.7 MiB |
| Personal，扩展关闭 | 588 ms | 34.2 MiB |
| Personal，四扩展开启 | 703 ms | 34.5 MiB |

- 流量聚合基准包含 28,800 条五分钟域名观测。与构建并行的三次查询平均约 2.26 秒，Go 分配约 63 KiB/次。执行 `go test ./internal/personal -run '^$' -bench BenchmarkTrafficRange -benchmem` 可重测。
- TLS 投影 10 个模拟节点、430 条观测，中位数 14.45 ms，跟踪分配峰值约 0.8 MB。该值只包含投影和编码。
- Uptime Worker dry-run 输出约 859 KiB JavaScript，Wrangler 报告 gzip 约 143 KiB。未测真实地区网络、Cloudflare 账户配额和高负载 Probe 并发。

## 仍需验证的边界

- 源端未保存或覆盖的 TLS 历史采样无法从原快照恢复。软件更新活动队列通过保留原 Durable Object 绑定延续，跨账号复制活动状态仍需要单独迁移。
- Uptime 独立状态页保留核心功能和认证，原 Next.js 组件级行为及旧 API 客户端兼容仍需部署端核对。对海外的实际 Cloudflare 探针调度、Webhook 和代理账户需要预生产烟测。
- Linux amd64 用于本地运行验证。推送触发的 GitHub Actions 已完成八个平台的构建，其中 Windows Agent 从源码构建。其它平台的原生运行仍待验证。
- 整合分支已推送到个人 fork，并保留为草稿 PR。无生产部署、真实数据导入或上游 PR。[个人 fork 的 PR #1](https://github.com/ccawmiku/beszel/pull/1) · [八平台构建](https://github.com/ccawmiku/beszel/actions/runs/46715408017)
