# 架构与执行模型

Loop 将协调与执行分开：网关记录事实，本地 daemon 驱动智能体与 Git。

```mermaid
flowchart TB
  UI[Web 工作台] --> Gateway[网关 · HTTP API]
  SDK[网站 SDK / 项目 API / Skill / 飞书] --> Gateway
  Gateway --> PG[(PostgreSQL)]
  Gateway --> R2[(对象存储 · S3 或 R2)]
  Gateway --> Lark[飞书消息与 Wiki]
  Daemon[本地 Node daemon] <-->|HTTP · 租约 · 事件| Gateway
  Daemon --> ACP[ACP 智能体会话]
  ACP --> WT[独立 Git worktree]
  Daemon --> GH[GitHub PR 与合并]
```

## 目录

- `apps/web/app`：页面与 API 路由。
- `apps/web/lib`：数据访问、任务、身份、空间、集成和持久后台任务。
- `apps/web/lib/database`、`apps/web/lib/storage`：按部署形态选择的数据库驱动与对象存储实现。
- `apps/web/components`：页面组件与共享 UI。
- `apps/web/sdk`：浏览器反馈 SDK；构建产生 `public/sdk.js`。
- `apps/daemon/src`：ACP 会话、机器发现、worktree、GitHub 流程与发布。
- `packages/core/src`：共享状态机、任务属性和会话事件。

## 反馈与任务

所有入口调用 `submitFeedback`，首先产生反馈。符合条件的小反馈可以进入项目池；数量达到阈值或管理员手动处理时，合成一个任务、一个会话和一个 PR。Skill 提交如果带了用户已经推送的提交，则单独成任务，工作树从那次提交开始。

反馈来源与任务分离，因此合并后仍能通知原聊天，也能逐条保留可信度声明。没有最长自动等待时间，凑不满时需要手动触发。

## 执行与审核

任务记录机器、智能体、模型和思考程度。daemon 领取租约，使用独立 worktree 启动会话，批量回传幂等事件。心跳独立于执行循环，避免长时间测试或推送导致租约过期。

完成一轮后，daemon 运行项目声明的检查、推送分支并创建 PR。审核记录批准的提交哈希；主分支同步使用 merge 保留已解决的冲突；产生新提交后需要重新审核。真实冲突持久交回原会话处理，完成后更新原 PR。

项目配置环境后，新任务轮次先合入 dev。daemon 查询 GitHub Actions 或 GitLab CI 的分支流水线，成功后交给原会话验证预览。多个任务可共用一个 dev → main PR/MR，用户确认合入 main 后，daemon 等待生产流水线，再恢复原会话执行生产回归。网关按轮次记录部署提交和测试结果。旧轮次继续使用原会话执行项目发布说明。

工作会话通过 MCP 工具 `report_task_progress` 推进任务。完成开发后用 `development_complete` 交接，守护进程等本轮结束，再提交工作树改动、执行项目检查并推送 PR/MR。网关收到交接和提交记录后才进入预览部署或项目设置的审核流程。`blocked` 说明需要谁提供什么，任务转为「需要你」。`resume_production` 用于生产故障后的修复轮次，当外部条件已验证、工作树没有新改动时，接回上一轮已合入的版本继续部署和回归。守护进程等本轮结束后再提交请求，网关按当前轮次、会话和租约处理。生产合并由用户批准，环境测试通过 `report_environment_test` 提交结果。

任务会话始终可以发消息。消息先存到任务收件箱，守护进程在能开启下一轮时投递。发布期间收到的修改意见在发布结束后进入开发。已经合并的任务继续开发时，保留原会话并进入新的轮次，新改动走新的 PR。

流程条可以把发布退回审核，再从审核退回开发。正在发布时，回退请求等本次发布结束后生效。退回审核会撤销原批准，保留已经合并的提交和发布结果记录。

## 技术方案与飞书

已启用空间的任务先以只分析方式输出结构化方案。网关保存版本并创建 Wiki 文档；同步成功后，根据审核设置决定等待人工批准或继续实现。

方案按 task、round、revision 保存；批准绑定具体 revision。实现和发布记录追加到同一任务文档。既有方案任务继续迭代时保留前轮历史，不把旧事件当作新轮输出。

消息、通知与文档同步使用持久数据库记录、执行租约、幂等键和远端对账。写入请求结束后会顺手补做。Cloudflare 上没有定时任务，由连到该网关的 daemon 每 10 分钟再补一次；Node 网关自己每分钟补做，daemon 不再重复。

## 身份与数据

账号由管理员创建，不开放注册。超级管理员使用数据库角色管理空间和账号；项目按空间隔离，任务和反馈继承项目归属。机器可以接入多个空间。

浏览器使用签名会话；管理 API、daemon 与项目 API 密钥承担不同职责。SDK 公钥允许嵌入前端，身份签名密钥只能保存在接入网站的服务端。飞书凭证在网关加密保存，不能交给 daemon 或智能体。

协议细节见 [daemon 协议](contracts/daemon-protocol.md)、[任务状态](contracts/task-states.md) 和 [会话事件](contracts/session-events.md)。契约文档记录部分演进背景，实现与测试是当前行为的依据。
