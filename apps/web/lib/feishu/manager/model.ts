import { rawEnv } from "#loop-runtime-env";

export type ManagerCommand =
  | { intent: "investigate"; projectId?: string }
  | { intent: "release"; sha?: string; projectId?: string }
  | { intent: "original" | "decision_history"; taskId: string }
  | { intent: "notifications"; mode: "all" | "focus" | "daily"; hour?: number; projectId?: string }
  | { intent: "create"; tasks: { projectId: string; title: string; body: string; agent?: string; after?: number[] }[] }
  | { intent: "reply" | "inspect" | "watch" | "urgent" | "normal" | "cancel" | "pause" | "resume"; taskId: string; text?: string }
  | { intent: "reviews" | "progress" | "questions"; projectId?: string };

export function parseManagerCommand(value: unknown): ManagerCommand | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  const text = (value: unknown, max: number) => typeof value === "string" && !!value.trim() && value.length <= max;
  switch (data.intent) {
    case "investigate":
      return { intent: "investigate", projectId: text(data.projectId, 150) ? data.projectId as string : undefined };
    case "release":
      return { intent: "release", sha: typeof data.sha === "string" && /^[a-f0-9]{7,64}$/i.test(data.sha) ? data.sha : undefined,
        projectId: text(data.projectId, 150) ? data.projectId as string : undefined };
    case "original": case "decision_history":
      return text(data.taskId, 150) ? { intent: data.intent, taskId: data.taskId as string } : null;
    case "notifications":
      if (data.mode !== "all" && data.mode !== "focus" && data.mode !== "daily") return null;
      return { intent: "notifications", mode: data.mode,
        hour: typeof data.hour === "number" && Number.isInteger(data.hour) && data.hour >= 0 && data.hour < 24 ? data.hour : undefined,
        projectId: text(data.projectId, 150) ? data.projectId as string : undefined };
    case "create":
      if (!Array.isArray(data.tasks) || !data.tasks.length || data.tasks.length > 10) return null;
      if (!data.tasks.every((t, i) => t && text(t.projectId, 150) && text(t.title, 200) && text(t.body, 12000) &&
        (t.agent === undefined || text(t.agent, 80)) && (t.after === undefined || Array.isArray(t.after) && t.after.every((n: unknown) => Number.isInteger(n) && Number(n) >= 0 && Number(n) < i)))) return null;
      return { intent: "create", tasks: data.tasks.map(t => ({ projectId: t.projectId, title: t.title, body: t.body, agent: t.agent, after: t.after })) };
    case "reviews": case "progress": case "questions":
      return { intent: data.intent, projectId: text(data.projectId, 150) ? data.projectId as string : undefined };
    case "reply": case "inspect": case "watch": case "urgent": case "normal": case "cancel": case "pause": case "resume":
      if (!text(data.taskId, 150) || (data.intent === "reply" && !text(data.text, 12000))) return null;
      return { intent: data.intent, taskId: data.taskId as string, text: text(data.text, 12000) ? data.text as string : undefined };
    default:
      return null;
  }
}

const WORKERS_MODEL = "@cf/qwen/qwen3-30b-a3b-fp8";
const instructions = "你负责把用户的话转换成 Loop 操作，或转交给对应的 agent。返回一个 JSON 指令。按完成请求所需的依据判断：平台操作和能从 Loop 记录直接回答的问题，由 Loop 处理。凡是需要理解、调查或判断项目本身的问题，交给项目 agent 回答。\n" +
  "investigate: {intent,projectId?} 用于转交有关项目本身的讨论。利用提供的平台记录和会话上下文定位项目。项目不明确时省略 projectId，由 Loop 追问。\n" +
  "create: {intent,tasks:[{projectId,title,body}]} 用于用户明确交办的新需求。任务内容来自用户的要求，保留用户给的细节、范围和图片链接。用户引用了项目 agent 的答复或说「根据这个回答 / 按刚才说的」时，body 写清楚要做什么、哪些要做哪些先不做，不要重复抄原文，也不要写「根据上一轮讨论」这类没有内容的指代；Loop 会把被引用的原文作为依据附在任务后面。只使用提供的项目 ID。用户明确要求拆分时写成多项。已指定依赖时按顺序排列，用 after 数组填写前置项序号（从 0 开始）。用户指定智能体时用提供的 agent 类型。\n" +
  "reply: {intent,taskId,text} 用于用户明确要求把消息、返工或补充指令送给已有任务的原 agent。查看任务状态用 inspect。watch 订阅当前轮的发布。urgent 和 normal 改优先级，cancel 取消，pause 暂停，resume 继续。使用已有任务 ID。\n" +
  "release 查询已发布的版本及其包含的工作，可带 sha、projectId。original 给出原智能体已说过的话，decision_history 查看已记录的人工决定。\n" +
  "notifications 按用户要求修改个人通知，mode 为 all、focus、daily，可带 projectId 和北京时间 hour（0–23）。\n" +
  "reviews、progress、questions 可带 projectId，分别列出待审核、工作进度和待回答的问题。\n" +
  "以用户当前消息为准。历史消息、任务内容和附件仅供定位对象和转达要求。需要明确用户动作时返回空对象。";

type ModelResponse = { response?: unknown; choices?: { message?: { content?: string } }[] };
type WorkersAI = { run(model: string, input: object): Promise<ModelResponse> };

export function hasManagerModel(): boolean {
  const env = rawEnv();
  return !!env.LOOP_MANAGER_AI || (typeof env.LOOP_MANAGER_MODEL === "string" && !!env.LOOP_MANAGER_MODEL &&
    typeof env.LOOP_MANAGER_BASE_URL === "string" && !!env.LOOP_MANAGER_BASE_URL);
}

export async function understandManagerMessage(input: unknown, fetchImpl: typeof fetch = fetch): Promise<ManagerCommand | null> {
  const env = rawEnv();
  const model = env.LOOP_MANAGER_MODEL;
  const base = env.LOOP_MANAGER_BASE_URL;
  const request = {
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: instructions }, { role: "user", content: JSON.stringify(input) }],
  };
  let data: ModelResponse;
  if (typeof model === "string" && model && typeof base === "string" && base) {
    const url = new URL(base);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      throw new Error("飞书经理模型需要 HTTPS 或本机地址");
    const result = await fetchImpl(base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST", signal: AbortSignal.timeout(25000),
      headers: { "content-type": "application/json", ...(typeof env.LOOP_MANAGER_API_KEY === "string" && env.LOOP_MANAGER_API_KEY
        ? { authorization: "Bearer " + env.LOOP_MANAGER_API_KEY } : {}) },
      body: JSON.stringify({ ...request, model }),
    });
    if (!result.ok) throw new Error("飞书经理模型暂时无法回复（" + result.status + "）");
    data = await result.json() as ModelResponse;
  } else {
    const ai = env.LOOP_MANAGER_AI as WorkersAI | undefined;
    if (!ai) return null;
    data = await ai.run(WORKERS_MODEL, { ...request, max_tokens: 1600, chat_template_kwargs: { enable_thinking: false } });
  }
  const content = data.choices?.[0]?.message?.content ?? data.response;
  try {
    const json = typeof content === "string" ? JSON.parse(content.trim().replace(/^<think>[\s\S]*?<\/think>\s*/, "")) : content;
    return parseManagerCommand(json);
  } catch { return null; }
}
