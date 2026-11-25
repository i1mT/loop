---
name: loop
description: 把已经和用户聊完的技术方案提交到 Loop 执行。用户说交给 Loop、提交到 Loop、不用在这看着了，或方案已经定了要创建 Loop 任务时使用。创建前必须检查当前会话有没有写了一半或还没推送的代码。
---

# 交给 Loop

用户在这个仓库里把方案聊清楚之后，用本技能创建 Loop 任务。创建之后用户不需要继续盯着这段对话。Loop 会在它自己的任务分支上接着做，并打开 PR。

脚本在本技能目录的 `scripts/loop.mjs`。在用户仓库里执行它，不要自己拼 curl。例如：`node "<本技能目录>/scripts/loop.mjs" inspect`。

## 配置

项目接入页创建 API 密钥。在仓库根目录写 `.loop/config.json`，不要提交：

```json
{
  "url": "https://loop.example.com",
  "key": "lp_你的密钥"
}
```

`url` 是 Loop 网关地址，不要带末尾斜杠。先运行 `node scripts/loop.mjs inspect`。`config.configured` 必须是 true，`config.tracked` 必须是 false。

## 创建前先看这段对话和本地仓库

1. 运行 `node scripts/loop.mjs inspect`，读它打印的 JSON。
2. 对照当前对话：有没有已经改过文件、写过代码、产生过提交。聊天里贴过的图片也算，后面要一起上传。
3. 判断本地状态：
   - `dirty`、`untrackedCode`、`unpushed` 有内容：这些就是写了一半的代码。属于这次方案时，先提交再推送，然后带着 `--continue` 创建。不要创建让 Loop 从主分支重做。
   - 只有 `ahead` 有内容，工作区是干净的，而且已经推送：这些提交如果是这次方案的一部分，用 `--continue`。用户明确说这些提交和这次无关时，才可以用 `--ignore-pushed`。
   - 什么都没有：直接创建。任务从项目主分支开始。
4. 无关的未提交改动不要塞进这次提交，也不要带着它们创建任务。先告诉用户，让用户自己处理。

在默认分支（通常是 `main`）上有改动时，不要提交到默认分支。`prepare` 必须带 `--branch`。

只提交这次方案相关的文件：

```bash
node scripts/loop.mjs prepare --branch feat/login --message "登录页改了一半" --path src/login.ts
```

已经在功能分支上时不要再传另一个 `--branch`。准备结果里如果还有 `dirty` 或 `untrackedCode`，任务还不能创建。

## 创建任务

把聊定的方案写进一个临时文件，包含背景、要做的事、验收和已经决定的取舍。然后：

```bash
node scripts/loop.mjs create --title "登录按钮改成进入" --body-file /tmp/loop-task.md --continue --image screenshot.png
```

- 有图片就重复 `--image`。支持 png、jpg、gif、webp，单张不超过 5MB。脚本会上传，并把图片放进任务说明。
- 从已有提交继续时必须加 `--continue`。Loop 会新建自己的任务分支，起点是这次提交，PR 里包含这些已有改动。不会继续往用户当前分支上推。
- 没有本地实现时不要加 `--continue`。
- 需要先审方案时加 `--plan-review`。默认直接执行。
- 命令退出码 3 表示本地还有代码没交接完。读 stdout 里的文件列表，处理完再创建。不要改用别的方式绕过。

创建成功后，把任务链接告诉用户，并说明 Loop 会接着做。如果结果里 `continuationReady` 是 false，告诉用户先升级这台机器上的 loopd，否则任务会一直等着。
