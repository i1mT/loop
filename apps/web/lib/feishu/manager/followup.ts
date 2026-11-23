import type { Db } from "../../pg.ts";
import { canAnswerQuestion, getHumanQuestion } from "../../human-questions.ts";
import { getBindingById } from "../bindings.ts";
import { linkedUser } from "../jobs/questions.ts";
import { enqueueReply } from "../jobs/store.ts";
import { managerTasks, taskLine } from "./tasks.ts";

/** 到达用户订阅的轮次结果后发回原话题。待确认会提醒一次，仍继续等待最终结果。 */
export async function scanReleaseWatches(db: Db, origin: string) {
  const watches = (await db.prepare(`SELECT w.*,b.space_id,t.stage FROM feishu_release_watches w
    JOIN tasks t ON t.id=w.task_id JOIN space_feishu_bindings b ON b.id=w.binding_id
    WHERE w.fulfilled_at IS NULL AND b.enabled=1 AND (t.round<>w.round OR t.stage IN ('published','failed','publish_review','cancelled','rejected'))
    AND NOT EXISTS(SELECT 1 FROM feishu_jobs j WHERE j.dedupe_key='release-watch:' || w.binding_id || ':' || w.task_id || ':' || w.round || ':' || w.user_id || ':' || t.stage)
    ORDER BY t.updated_at LIMIT 60`).all<{
      binding_id: string; task_id: string; user_id: string; space_id: string; stage: string; round: number;
      chat_id: string; message_id: string; in_thread: boolean;
    }>()).results;
  for (const watch of watches) {
    const [task] = await managerTasks(db, { spaceId: watch.space_id, userId: watch.user_id, projectId: null, group: watch.in_thread }, { taskId: watch.task_id });
    const key = `release-watch:${watch.binding_id}:${watch.task_id}:${watch.round}:${watch.user_id}:${watch.stage}`;
    if (task) {
      const text = task.round === watch.round ? taskLine(task) + (task.productionSha ? "\n生产提交 " + task.productionSha.slice(0, 8) : "")
        : task.title + "已经进入新一轮。点击查看上一轮记录。";
      await enqueueReply(db, watch.binding_id, watch.message_id, watch.chat_id, text + "\n" + origin + "/tasks/" + task.id,
        key, { replyInThread: watch.in_thread });
    }
    if (!task || task.round !== watch.round || task.stage !== "publish_review") {
      await db.prepare(`UPDATE feishu_release_watches SET fulfilled_at=? WHERE binding_id=? AND task_id=? AND round=? AND user_id=?`)
        .bind(Date.now(), watch.binding_id, watch.task_id, watch.round, watch.user_id).run();
    }
  }
}

/** 只向从飞书发起追问的原消息回复，不混入其它任务会话。 */
export async function scanQuestionFollowups(db: Db) {
  const replies = (await db.prepare(`SELECT i.id,j.binding_id,j.payload,q.id AS question_id,e.payload AS answer
    FROM session_events e JOIN inbox i ON e.session_id=i.session_id AND e.payload::jsonb->>'inboxId'=i.id::text
    JOIN human_questions q ON q.id=i.request_id JOIN tasks t ON t.id=q.task_id AND t.round=q.round
    JOIN feishu_jobs j ON j.id=i.dedupe_key AND j.kind='inbox'
    WHERE e.kind='question_followup' AND i.option_id='clarify' AND e.payload::jsonb->>'round'=q.round::text
    AND NOT EXISTS(SELECT 1 FROM feishu_jobs r WHERE r.dedupe_key='question-followup:' || i.id)
    ORDER BY i.id LIMIT 60`).all<{ id: number; binding_id: string; question_id: string; payload: string; answer: string }>()).results;
  for (const item of replies) {
    const { message, sender } = JSON.parse(item.payload) as {
      message: { message_id: string; chat_id: string; chat_type: string };
      sender: { sender_id: { open_id?: string } };
    };
    const binding = await getBindingById(db, item.binding_id);
    const question = await getHumanQuestion(db, item.question_id);
    const openId = sender.sender_id?.open_id;
    const user = binding && openId && await linkedUser(db, binding, openId);
    if (!binding?.enabled || !question || !user || !await canAnswerQuestion(db, question, user.user_id, binding.space_id)) continue;
    if (message.chat_type === "group" && (!question.machineShared || !await db.prepare(
      "SELECT 1 FROM feishu_chat_routes WHERE binding_id=? AND chat_id=? AND project_id=? AND enabled=1",
    ).bind(binding.id, message.chat_id, question.projectId).first())) continue;
    const { text } = JSON.parse(item.answer) as { text: string };
    await enqueueReply(db, item.binding_id, message.message_id, message.chat_id,
      text ? "原智能体的答复\n" + text : "原智能体完成了调查，具体情况请查看原会话。",
      "question-followup:" + item.id, { replyInThread: message.chat_type === "group", questionId: item.question_id });
  }
}
