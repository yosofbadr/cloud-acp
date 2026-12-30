import type { CreateElicitationResponse, ElicitationPropertySchema, ElicitationSchema } from "@agentclientprotocol/sdk";

export const UNATTENDED_MARKER = "A coordinating agent started this session.";

export const QUESTION_INSTRUCTIONS =
  "To ask something, push what is done and end your turn with one fenced block whose language is `question`, holding JSON on a single line: " +
  '{"questions":[{"header":"Storage","question":"Where should drafts live?","multiSelect":false,"options":[{"label":"Server","description":"Syncs between devices"},{"label":"This device","description":"Works offline"}]}]}. ' +
  "Leave options out for a free-text answer. For a plan, write the plan first, then ask whether to go ahead. " +
  "The person sees the block as a form, and the answer arrives as your next message.";

export interface CloudQuestion {
  header: string | null;
  question: string;
  multiSelect: boolean;
  options: Array<{ label: string; description: string | null }>;
}

type FormContent = Extract<CreateElicitationResponse, { action: "accept" }>["content"];

const questionBlockPattern = /^```question[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseQuestions(json: string): CloudQuestion[] | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const listed = Array.isArray(value) ? value : record(value)?.questions ?? [value];
  if (!Array.isArray(listed) || listed.length === 0) return null;
  const questions: CloudQuestion[] = [];
  for (const item of listed) {
    const entry = record(item);
    const question = text(entry?.question);
    if (!entry || !question) return null;
    const options = new Map<string, CloudQuestion["options"][number]>();
    for (const option of Array.isArray(entry.options) ? entry.options : []) {
      const label = text(option) ?? text(record(option)?.label);
      if (label) options.set(label, { label, description: text(record(option)?.description) });
    }
    questions.push({
      header: text(entry.header),
      question,
      multiSelect: entry.multiSelect === true && options.size > 0,
      options: [...options.values()],
    });
  }
  return questions;
}

export function findQuestions(message: string): CloudQuestion[] | null {
  const block = [...message.matchAll(questionBlockPattern)].at(-1);
  return block ? parseQuestions(block[1]) : null;
}

export function renderQuestionBlocks(message: string): string {
  return message.replace(questionBlockPattern, (block, json: string) => {
    const questions = parseQuestions(json);
    if (!questions) return block;
    return questions.map(({ question, options }) => [
      `**${question}**`,
      ...options.map(({ label, description }) => `- ${label}${description ? `: ${description}` : ""}`),
    ].join("\n")).join("\n\n");
  });
}

export function buildQuestionForm(questions: CloudQuestion[]): ElicitationSchema {
  const properties: Record<string, ElicitationPropertySchema> = {};
  questions.forEach((question, index) => {
    const id = `q${index + 1}`;
    const heading = { title: question.header ?? `Question ${index + 1}`, description: question.question };
    const choices = question.options.map(({ label, description }) => ({
      const: label,
      title: label,
      ...(description ? { description } : {}),
    }));
    if (question.multiSelect) {
      properties[id] = { type: "array", ...heading, items: { anyOf: choices } };
    } else if (choices.length > 0) {
      properties[id] = { type: "string", ...heading, oneOf: choices };
      properties[`${id}__other`] = { type: "string", title: "Other", description: "Your own answer" };
    } else {
      properties[id] = { type: "string", ...heading };
    }
  });
  return { type: "object", properties };
}

export function formatAnswers(questions: CloudQuestion[], content: FormContent): string {
  const lines = questions.map(({ question }, index) => {
    const id = `q${index + 1}`;
    const chosen = content?.[id];
    const answer = Array.isArray(chosen) ? chosen.join(", ") : text(chosen) ?? text(content?.[`${id}__other`]);
    return `- ${question}\n  ${answer || "No answer. Choose yourself and say what you chose."}`;
  });
  return `Answers to your questions:\n${lines.join("\n")}`;
}
