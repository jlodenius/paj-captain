import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "./types.ts";

function preview(text: string) {
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`;
}

function summarizeTask(task: Task, refreshedRegistration?: string) {
  const replies = new Map(
    task.replies.map((reply) => [reply.questionId, reply.status]),
  );
  const unanswered = task.questions.filter(
    (question) =>
      !question.supersededBy && replies.get(question.id) !== "queued",
  );
  const uncertainReplies = task.replies.filter(
    (reply) => reply.status !== "queued",
  );
  const nextQuestion =
    task.status !== "completed" &&
    task.ownerPajSessionId === refreshedRegistration
      ? unanswered.find((question) => !replies.has(question.id))
      : undefined;
  return {
    taskId: task.id,
    worker: preview(task.target.name),
    freshness:
      task.ownerPajSessionId === refreshedRegistration
        ? "refreshed"
        : "last_known",
    status: task.status === "completed" ? "result_reported" : task.status,
    assignment: preview(task.assignment),
    requestEnqueue: task.requestMessageId
      ? "enqueue_confirmed"
      : task.status === "prepared"
        ? "prepared"
        : "unknown",
    unansweredQuestions: unanswered.length,
    questionsTruncated: task.questionsTruncated === true,
    nextQuestion: nextQuestion
      ? { id: nextQuestion.id, text: preview(nextQuestion.text) }
      : null,
    uncertainReplies: uncertainReplies.length,
    nextUncertainReply: uncertainReplies[0]
      ? {
          questionId: uncertainReplies[0].questionId,
          status: uncertainReplies[0].status,
        }
      : null,
    reportedOutcome: task.result ? preview(task.result.text) : null,
  };
}

type TaskSummary = ReturnType<typeof summarizeTask>;

const needsAttention = (row: TaskSummary) =>
  row.unansweredQuestions > 0 ||
  row.uncertainReplies > 0 ||
  row.requestEnqueue !== "enqueue_confirmed";

const singleLine = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
const displayLine = (text: string) => preview(singleLine(text));

export function renderHumanTasks({
  tasks,
  capacity,
  freshness,
  task,
  refreshedRegistration,
}: {
  tasks: Task[];
  capacity: { remainingTasks: number; remainingBytes: number };
  freshness: { status: "refreshed" } | { status: "last_known"; reason: string };
  task?: Task;
  refreshedRegistration?: string;
}) {
  const title =
    freshness.status === "refreshed"
      ? "Captain tasks — refreshed for the current Paj registration"
      : freshness.reason === "captain_off"
        ? "Captain tasks — last known (Captain is off; saved ledger only)"
        : `Captain tasks — last known (${freshness.reason.replaceAll("_", " ")})`;
  const describe = (row: TaskSummary) => {
    const attention = [
      row.requestEnqueue === "prepared"
        ? "request prepared"
        : row.requestEnqueue === "unknown"
          ? "request enqueue uncertain"
          : "",
      row.unansweredQuestions ? `${row.unansweredQuestions} unanswered` : "",
      row.uncertainReplies
        ? `${row.uncertainReplies} uncertain ${row.uncertainReplies === 1 ? "reply" : "replies"}`
        : "",
      row.questionsTruncated ? "question history truncated" : "",
    ].filter(Boolean);
    const status = [
      row.status.replaceAll("_", " "),
      freshness.status === "refreshed" && row.freshness === "last_known"
        ? "earlier registration: last known"
        : "",
      ...attention,
    ]
      .filter(Boolean)
      .join("; ");
    const outcome = row.reportedOutcome
      ? ` — report: ${displayLine(row.reportedOutcome)}`
      : "";
    return `${singleLine(row.taskId)}  ${displayLine(row.worker)} [${status}] — ${displayLine(row.assignment)}${outcome}`;
  };
  if (task) {
    const detail = JSON.stringify(task, null, 2).replace(
      /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) =>
        character.length === 1
          ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
          : `\\u${character.charCodeAt(0).toString(16)}\\u${character.charCodeAt(1).toString(16)}`,
    );
    return `${title}\n${describe(summarizeTask(task, refreshedRegistration))}\nA receipt is not execution; a worker report is not verified success.\n\nRetained details:\n${detail}`;
  }
  const summaries = tasks.map((item) =>
    summarizeTask(item, refreshedRegistration),
  );
  const attention = (row: TaskSummary) =>
    needsAttention(row) || row.questionsTruncated;
  summaries.sort((a, b) => Number(attention(b)) - Number(attention(a)));
  const count = summaries.filter(attention).length;
  return [
    title,
    `${tasks.length} tracked · ${count} ${count === 1 ? "needs" : "need"} attention · ${capacity.remainingTasks} slots / ${capacity.remainingBytes.toLocaleString("en-US")} bytes remaining`,
    ...(summaries.length
      ? [
          ...summaries.map(
            (row) => `${attention(row) ? "!" : "-"} ${describe(row)}`,
          ),
          "Details: /captain tasks <task-id>",
          "A receipt is not execution; a worker report is not verified success.",
        ]
      : ["No saved assignments for this Pi session."]),
  ].join("\n");
}

export function renderTaskView(
  header: object,
  tasks: Task[],
  refreshedRegistration?: string,
  task?: Task,
) {
  const maxBytes = 32768;
  const value = task ?? tasks;
  const raw = JSON.stringify(value, null, 2);
  const bytes = Buffer.byteLength(raw);
  const summaries = tasks.map((item) =>
    summarizeTask(item, refreshedRegistration),
  );
  summaries.sort(
    (a, b) => Number(needsAttention(b)) - Number(needsAttention(a)),
  );
  const encode = (shown: number, extra: object = {}) =>
    JSON.stringify(
      {
        ...header,
        totalTasks: summaries.length,
        shownTasks: shown,
        tasks: summaries.slice(0, shown),
        ...extra,
      },
      null,
      2,
    );
  const inline = encode(summaries.length, task ? { detail: task } : {});
  if (bytes <= maxBytes && Buffer.byteLength(inline) <= maxBytes) {
    return {
      content: [{ type: "text" as const, text: inline }],
      details: value,
    };
  }
  let fullOutputPath: string | undefined;
  try {
    const file = join(
      mkdtempSync(join(tmpdir(), "paj-captain-output-")),
      "result.json",
    );
    writeFileSync(file, raw, { mode: 0o600, flag: "wx" });
    fullOutputPath = file;
  } catch {
    /* The summary is still useful if detail cannot be written. */
  }
  const fallback = {
    truncated: true,
    bytes,
    ...(fullOutputPath && Buffer.byteLength(fullOutputPath) <= 4096
      ? { fullOutputPath }
      : { detailUnavailable: true }),
  };
  let shown = summaries.length;
  let text = encode(shown, fallback);
  while (Buffer.byteLength(text) > maxBytes && shown > 0)
    text = encode(--shown, fallback);
  return { content: [{ type: "text" as const, text }], details: fallback };
}
