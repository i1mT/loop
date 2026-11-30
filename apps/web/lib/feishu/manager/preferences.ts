import type { Db } from "../../pg.ts";
import type { TurnInput } from "./conversation.ts";
import type { ManagerScope } from "./tasks.ts";
import { managerTasks, reviewItems, taskLine } from "./tasks.ts";
import { listHumanQuestions } from "../../human-questions.ts";
import { enqueueReply } from "../jobs/store.ts";

export type NotificationMode = "all" | "focus" | "daily";

export async function saveNotificationPreference(input: TurnInput, scope: ManagerScope, mode: NotificationMode, hour = 18) {
  if (input.group) return "请在私聊里设置自己的通知偏好。";
  await input.db.prepare("INSERT INTO feishu_manager_preferences(binding_id,user_id,project_key,mode,chat_id,message_id,at_hour) VALUES(?,?,?,?,?,?,?) " +
    "ON CONFLICT(binding_id,user_id,project_key) DO UPDATE SET mode=EXCLUDED.mode,chat_id=EXCLUDED.chat_id,message_id=EXCLUDED.message_id,at_hour=EXCLUDED.at_hour")
    .bind(input.binding.id, input.userId, scope.projectId ?? "", mode, input.chatId, input.messageId, hour).run();
  const text = mode === "all" ? "跟进全部常规进度" : mode === "focus" ? "只发待决定事项和重要结果" : "常规进度汇总到北京时间 " + hour + ":00";
  return (scope.projectId ? "当前项目" : "这个空间") + "的私聊通知已改为「" + text + "」。";
}

export async function scanDailySummaries(db: Db, now = new Date()) {
  const local = new Date(now.getTime() + 8 * 3600000);
  const day = local.toISOString().slice(0, 10);
  const preferences = (await db.prepare("SELECT m.*,b.space_id FROM feishu_manager_preferences m JOIN space_feishu_bindings b ON b.id=m.binding_id " +
    "WHERE b.enabled=1 AND m.mode='daily' AND m.at_hour<=? AND (m.last_summary IS NULL OR m.last_summary<?) ORDER BY m.last_summary NULLS FIRST LIMIT 30")
    .bind(local.getUTCHours(), day).all<{ binding_id: string; user_id: string; space_id: string; project_key: string; chat_id: string; message_id: string }>()).results;
  for (const pref of preferences) {
    const scope = { spaceId: pref.space_id, userId: pref.user_id, projectId: pref.project_key || null, group: false };
    const [tasks, reviews, questions] = await Promise.all([
      managerTasks(db, scope, { filter: "progress" }), reviewItems(db, scope),
      listHumanQuestions(db, scope.spaceId, scope.projectId, scope.userId),
    ]);
    if (tasks.length || reviews.length || questions.length) {
      const text = ["Loop 进度汇总", "待回答 " + questions.length + " 项，待审核 " + reviews.length + " 项",
        ...tasks.slice(0, 10).map(taskLine)].join("\n");
      await enqueueReply(db, pref.binding_id, pref.message_id, pref.chat_id, text,
        ["manager-summary", pref.binding_id, pref.user_id, pref.project_key, day].join(":"));
    }
    await db.prepare("UPDATE feishu_manager_preferences SET last_summary=? WHERE binding_id=? AND user_id=? AND project_key=? AND mode='daily'")
      .bind(day, pref.binding_id, pref.user_id, pref.project_key).run();
  }
}
