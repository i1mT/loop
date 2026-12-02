# 任务阶段状态机

事实源：`packages/core/src/task-states.ts`（代码与本文不一致时以代码为准并修正本文）。测试：`packages/core/src/contracts.test.ts`。

## 阶段

| 阶段 | 含义 | 是否终态 |
|---|---|---|
| `received` | 已收到，未派发（分类、属性已在此刻由网关定好） | |
| `batched` | 小改动，等待合并批次 | |
| `held` | 被拦下（疑似恶意等），等管理员放行 | |
| `queued` | 已派发，等待会话启动 | |
| `running` | 智能体会话执行中 | |
| `needs_you` | 需要人介入（结构化请求，替代旧的 `blocked`） | |
| `plan_reviewing` | 方案审核中（要不要做） | |
| `plan_approved` | 方案已通过 | |
| `reviewing` | 已有预览，等待发布审核 | |
| `approved` | 发布审核通过，待发布 | |
| `publishing` | 发布执行中（智能体在项目主分支上发布） | |
| `publish_review` | 智能体发布结束但没有给出明确结论，等人确认结果 | |
| `published` | 已发布 | 终态 |
| `rejected` | 审核驳回 | 终态（可人工重开） |
| `failed` | 失败 | 终态（可人工重开） |
| `cancelled` | 已取消 | 终态（可人工重开） |

**没有 `blocked`。** 任何"需要人"的情况都是 `needs_you`，在网关里回复后回到 `running`。

## 转换表

| 从 | 可到 |
|---|---|
| received | batched, held, queued, cancelled, failed |
| batched | queued, cancelled |
| held | queued, cancelled |
| queued | running, failed, cancelled |
| running | needs_you, plan_reviewing, reviewing, preview_deploy, production_deploy, failed, cancelled |
| needs_you | running, plan_reviewing, production_deploy, cancelled, failed |
| plan_reviewing | plan_approved, rejected, cancelled |
| plan_approved | running, cancelled |
| reviewing | approved, rejected, running, cancelled（驳回后可回去改） |
| approved | publishing, cancelled |
| publishing | published, publish_review, failed, reviewing（发布前发现提交已变，必须重新审核；智能体明确说成功/失败直接到 published/failed，没有明确结论才到 publish_review） |
| publish_review | published, failed |

终态没有自动出边。人工操作可以继续原任务，或者用原内容新建任务。开发与方案接续复用原任务轮次和会话，重新领取后继续工作。发布重试复用本轮批准及合并记录。已发布任务收到开发意见时沿用会话并新增轮次。

## 硬约束（由测试保证）

1. `running` 不能直接到 `published`，必须经过 `reviewing → approved → publishing`。
2. 所有阶段都能从 `received` 到达（无孤立阶段）。
3. 终态没有自动出边。

## 需要人介入的触发

确定性规则（不依赖智能体自评）：
- `rule:main-moved`：main 前进且无法按预授权自愈（冲突不在自己改动范围内）。
- `rule:permission`：收到权限请求，策略为 ask。
- `rule:outside-scope`：改动超出任务范围（如改到不允许的目录）。
- `rule:refused`：智能体无权限请求却回复含 blocked（P-14）。
- `agent`：智能体通过 `needs_you` 事件提出问题（必须带选项）。

## 自动继续与停下等人

Loop 要自己把任务推进到完成。只有需要人协作、外部输入或授权时才停下，其余问题先交给原会话或自动重试。新增停下等人的出口前，先确认它不在下面的自动处理范围里。

自动处理，不打扰人：
- 模型服务暂时出错（5xx、限流、网络中断）或一轮没有任何输出：在原会话等 15 秒、1 分钟、3 分钟后各重试一次。已有输出时让智能体接着做，不重复原提示词。凭证、额度、权限类错误不重试。
- 部署流水线失败：测试、编译、校验这类脚本步骤失败，只要没有环境、权限或临时故障的证据，就把日志交给智能体修复。同一份失败连续出现三次才停下。临时故障自动重跑，最多两次。
- 测试智能体没有提交结论：自动重测两次。
- 发布 MR（dev → main）与 main 冲突：在用户确认之前就把 main 合入 dev，由原会话解决冲突，跑项目测试后直接推送到 dev，再重新创建或更新发布 MR。合并提交保留了 main 的历史，之后不会再次冲突。用户确认后才发现冲突时同样处理，因为 dev 变了，需要重新确认。main 前进但能自动合并时不动 dev。
- 托管平台拒绝合并但没有检测到冲突（例如仍在计算能否合并）：每 12 秒重试，最多三次。
- 交接前的检查命令改动了工作树：先把改动列表发给智能体处理一次。
- 智能体 30 分钟没有任何输出才升级为“需要你”，长时间的构建和测试不会触发。

停下等人，这些确实需要人：
- 智能体明确报告受阻（`blocked`）、提出业务问题或权限请求。
- 方案审核、生产合并确认。
- 部署失败的原因是权限、镜像拉取、调度等环境问题，或读不到任何日志。
- 流水线被跳过、提交被替换、PR 合入了不同的源提交、同一问题自动修复三次仍失败。
- 测试智能体明确报告环境受阻，或连续没有结论。

## 飞书项目问答

用户在飞书里问项目的问题时，网关把问题派给项目绑定的机器，由该机器上的 agent 在只读的代码副本里调查并回复。

- **不设总时限。** agent 只要还有输出（文字、思考、工具调用都算），就一直等它回复。连续 10 分钟没有任何输出才算卡死，回复里会说明是卡死而不是超时。
- **租约靠心跳续。** 执行机每 30 秒报一次「还在查」，网关把租约顺延 3 分钟。执行机掉线时租约到期，网关重派。网关明确说租约丢了（被别的机器接走、调查已结束、权限变化）时，执行机立刻停手，不会把「被中断」当成答复发出去。
- **定期汇报进度。** 每隔 2 分钟，如果 agent 又输出了新内容，就取最近的一段发成话题回复，让提问的人知道没有卡住。内容没变化不重复发，同一次调查最多发 20 条。
- 关机时立刻停止，不发任何答复，租约到期后由网关重派。

## 与旧线上状态的对应（迁移参考）

| 旧（Multica 推出） | 新 |
|---|---|
| `pending` / 未同步 | `received` |
| `held` | `held` |
| `unassigned` | 不再存在：属性前置，派发时必有执行者 |
| `executing` | `running` |
| `blocked` | `needs_you` |
| `plan_reviewing` / `plan_approved` | 同名 |
| `reviewing` / `approved` | 同名 |
| `published` | `published` |
| `missing` | 不再存在：不依赖外部 issue |

## dev 预览与 main 生产交付

启用项目环境设置后，新轮次展示排队、技术方案、开发、合并 dev 部署预览环境、在预览环境测试、发布生产和生产环境回归测试。

- 方案可以保存到 Loop，启用飞书绑定时继续同步 Wiki。方案审批沿用项目任务已有选项。
- 开发完成后进入 `preview_deploy`，合入 dev 并等待对应分支流水线成功。原会话在 `preview_test` 执行验证。明确失败时，网关保存测试报告并把修复消息投递给原会话，任务回到开发。修复后重新合入 dev、部署和复测，直到通过。缺少结论时先由原会话补充，明确受阻时保留原因。
- 进入 `production_review` 后准备共享 `dev → main` PR/MR。Loop 记录用户点击合并时确认的 PR/MR 和源提交。之后进入 `production_deploy`，等待 main 流水线成功。
- 生产确认展示待合入提交和批次内任务的验证状态。提交或验证状态变化后需要重新确认。
- **预览阶段的修改意见。** 用户在 `preview_deploy`、`preview_test`、`production_review` 看过预览后，在会话里发消息，Loop 把它当作一次人工发起的预览返工：
  1. 网关保存消息，并在发布状态里记一个意见标记（多条意见合并成一次返工，消息按顺序都交给智能体），同时叫醒执行机。
  2. 执行机持有租约，读到标记后回报「回到开发」。形状与预览测试失败一致：任务回到 `running`，PR 信息重置，工作树对齐最新 dev，用户的原话和一条交代背景的说明一起交给原会话。
  3. 智能体改完照常交接，Loop 重新合入 dev、部署预览、复测，通过后回到 `production_review`，再等用户确认合入 main。
  - 这是同一轮的返工，轮次不变；发布页「恢复记录」里显示「按你的意见修改」。
  - 已经开始合入生产（`production_deploy`、`production_test`）时不打断：生产版本已经确定，发消息会收到明确的提示，等这一轮发布完成后再发消息开新一轮。
  - main 已经被外部合并（有人直接在托管平台点了合并）时以事实为准，不退回开发。
- 外部合并通过分支提交历史或已合并的 PR/MR 识别。确认 main 已包含改动后，任务进入生产部署。已报错的任务也会定期查看合并和部署结果。只有包含该任务的生产部署成功，任务才进入 `production_test`。原会话使用生产环境执行回归，通过后进入 `published`。
- 包含多个任务的同一个部署版本共享流水线结果。部署失败时读取失败步骤和日志，同一次失败只允许一个任务发起自动重跑，每个分支提交的重跑次数由批内任务共享，最多两次。代码问题交给原会话，同一问题自动修复三次仍失败时保留记录并停在当前步骤。权限、配置及无法判断的失败显示原因和重试入口。
- 已开始的旧轮次继续沿用原状态路径。任务进入新轮次时使用项目当时的交付配置。
