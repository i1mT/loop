"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Textarea } from "@/components/ui/field.tsx";
import { apiPost } from "@/lib/client-api.ts";
import type { HumanQuestion } from "@/lib/human-questions.ts";

export function HumanQuestionCard({ question, reload }: { question: HumanQuestion; reload: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const { question: content } = question;

  async function submit(kind: "answer" | "clarify", optionId?: string) {
    setBusy(true);
    setStatus("");
    try {
      await apiPost("/api/tasks/" + question.taskId + "/answer", { requestId: question.id, optionId, responseKind: kind, text });
      setText("");
      setSubmitted(kind === "answer");
      setStatus(kind === "answer" ? "已记录决定，等待智能体接续" : "追问已送入原会话的收件箱");
      reload();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "提交失败");
      reload();
    } finally {
      setBusy(false);
    }
  }

  return <section className="grid gap-3 rounded-card border border-line bg-card p-4" aria-label="智能体提问">
    <p className="font-medium text-ink">{content.question}</p>
    {content.business?.evidence && <p className="whitespace-pre-wrap text-sm text-ink-2">{content.business.evidence}</p>}
    {content.suggestion && <p className="text-sm text-ink-2">建议 · {content.suggestion}</p>}
    {question.answer !== null ? <div className="text-sm" role="status">
      <p className="whitespace-pre-wrap">{question.answer}</p>
      <p className="text-ink-2">{question.deliveredAt ? "原会话已处理" : "已记录决定，等待智能体接续"}</p>
    </div> : question.active && !submitted ? <>
      <div className="grid gap-2">
        {content.options.map(option => <div className="flex flex-wrap items-center gap-2" key={option.id}>
          <Button size="sm" disabled={busy} onClick={() => void submit("answer", option.id)}>{option.label}</Button>
          {option.consequence && <span className="text-sm text-ink-2">{option.consequence}</span>}
        </div>)}
      </div>
      <Textarea aria-label="答复、补充条件或追问" placeholder="补充条件、自定义答复，或者先追问" value={text} onChange={e => setText(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void submit("answer")}>提交决定</Button>
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void submit("clarify")}>追问</Button>
      </div>
    </> : !submitted ? <p className="text-sm text-ink-2">题目已过期</p> : null}
    {status && question.answer === null && <p className="text-sm text-ink-2" role="status">{status}</p>}
  </section>;
}
