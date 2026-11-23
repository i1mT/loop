import { scanDailySummaries } from "../manager/preferences.ts";
import { scanProjectInquiryReplies } from "../manager/inquiries.ts";
import { managerTurn } from "../manager/conversation.ts";
import { scanQuestionFollowups, scanReleaseWatches } from "../manager/followup.ts";
import { cardForUpdate, linkedUser, processQuestionAction, scanQuestionCards, type QuestionAction } from "./questions.ts";
import { sendNotification, ThreadBusy, type OutgoingMessage } from "./threads.ts";
import type { Db } from "../../pg.ts";
import { getBindingById, getBindingSecrets } from "../bindings.ts";
import { FeishuClient } from "../client.ts";
import { claimJob, type Job } from "./store.ts";
import { scanStageEvents } from "./notifications.ts";
import { processMessage, type MessageEvent } from "./messages.ts";
export async function processFeishuJobs(
  db: Db,
  key: string,
  origin: string,
  limit = 20,
  fetchImpl?: typeof fetch,
): Promise<{ processed: number; failed: number; events: number }> {
  await scanProjectInquiryReplies(db);
  await scanQuestionCards(db, origin);
  await scanQuestionFollowups(db);
  await scanReleaseWatches(db, origin);
  await scanDailySummaries(db);
  const events = await scanStageEvents(db, origin);
  let processed = 0,
    failed = 0;
  for (let i = 0; i < limit; i++) {
    const job = await claimJob(db);
    if (!job) break;
    const outcome = await processJob(db, key, origin, job, fetchImpl);
    if (outcome === "processed") processed++;
    if (outcome === "failed") failed++;
  }
  return { processed, failed, events };
}

/** 回调只唤醒这条消息和它的回复。其他作业仍由定时扫描负责。 */
export async function processFeishuCallbackJob(db: Db, key: string, origin: string, dedupeKey: string, fetchImpl?: typeof fetch) {
  const job = await claimJob(db, dedupeKey);
  if (!job || await processJob(db, key, origin, job, fetchImpl) !== "processed") return;
  const reply = await claimJob(db, `${job.id}:reply`);
  if (reply) await processJob(db, key, origin, reply, fetchImpl);
}

async function processJob(db: Db, key: string, origin: string, job: Job, fetchImpl?: typeof fetch): Promise<"processed" | "deferred" | "failed"> {
  try {
    const binding = await getBindingById(db, job.binding_id);
    if (!binding?.enabled) throw new Error("机器人已停用");
    const client = new FeishuClient(
      await getBindingSecrets(db, binding.id, key),
      fetchImpl,
    );
    if (job.kind === "inbox")
      await processMessage(
        db,
        binding,
        JSON.parse(job.payload) as MessageEvent,
        job,
        client,
        origin,
      );
    else if (job.kind === "question-action") {
      const event = JSON.parse(job.payload) as QuestionAction;
      const index = event.action?.value?.reviewIndex;
      const openId = event.operator?.open_id;
      const chatId = event.context?.open_chat_id;
      const messageId = event.context?.open_message_id;
      if (typeof index === "string" && /^\d{1,2}$/.test(index) && openId && chatId && messageId) {
        const user = await linkedUser(db, binding, openId);
        const route = await db.prepare("SELECT project_id,enabled FROM feishu_chat_routes WHERE binding_id=? AND chat_id=?")
          .bind(binding.id, chatId).first<{ project_id: string; enabled: number }>();
        const matches = await db.prepare("SELECT payload FROM feishu_jobs WHERE binding_id=? AND remote_message_id=? AND kind='reply' LIMIT 1")
          .bind(binding.id, messageId).first<{ payload: string }>();
        const group = matches ? !!(JSON.parse(matches.payload) as OutgoingMessage).replyInThread : false;
        if (user && matches && (!group || route?.enabled)) await managerTurn({
          db, binding, job, origin, group, chatId, messageId, parentId: messageId,
          projectId: route?.project_id ?? null, userId: user.user_id, text: "批准 " + index,
        });
      } else {
        await processQuestionAction(db, binding, event, job.id);
      }
    } else if (job.kind === "question-update") {
      const payload = JSON.parse(job.payload) as { messageId: string; questionId: string };
      const card = await cardForUpdate(db, payload.questionId, origin);
      if (card) await client.updateCard(payload.messageId, card);
    } else {
      const payload = JSON.parse(job.payload) as OutgoingMessage;
      if (payload.taskId) {
        const task = await db
          .prepare("SELECT round FROM tasks WHERE id=?")
          .bind(payload.taskId)
          .first<{ round: number }>();
        if (!task || task.round !== payload.round) {
          await db
            .prepare(
              "UPDATE feishu_jobs SET state='done',finished_at=?,locked_until=0,error='任务轮次已经更新，已跳过过期通知' WHERE id=? AND lock_token=?",
            )
            .bind(Date.now(), job.id, job.lock_token)
            .run();
          return "processed";
        }
      }
      await sendNotification(db,client,job,payload);
    }
    await db
      .prepare(
        "UPDATE feishu_jobs SET state='done',finished_at=?,locked_until=0,error=NULL WHERE id=? AND lock_token=?",
      )
      .bind(Date.now(), job.id, job.lock_token)
      .run();
    return "processed";
  } catch (error) {
    if(error instanceof ThreadBusy){
      await db.prepare(`UPDATE feishu_jobs SET state='pending',attempts=attempts-1,next_at=?,locked_until=0 WHERE id=? AND lock_token=?`)
        .bind(Date.now()+1000,job.id,job.lock_token).run();
      return "deferred";
    }
    // 不保存外部 API 的原始响应，避免日志或错误详情含有凭证和消息正文。
    const detail = error instanceof Error ? error.message : "飞书操作失败";
    const safe = /飞书|目录|图片|文档|机器人|项目|反馈|账号|技术方案/.test(
      detail,
    )
      ? detail.slice(0, 240)
      : "操作暂时未完成，请检查连接后重试";
    await db
      .prepare(
        "UPDATE feishu_jobs SET state=?,next_at=?,locked_until=0,error=? WHERE id=? AND lock_token=?",
      )
      .bind(
        job.attempts >= 8 ? "failed" : "pending",
        Date.now() + Math.min(3600000, 1000 * 2 ** job.attempts),
        safe,
        job.id,
        job.lock_token,
      )
      .run();
    return "failed";
  }
}
