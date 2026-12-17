import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const FEEDBACK_REPO = "luarss/alternativespe-mcp";
const GH_TIMEOUT_MS = 15_000;
const MAX_URL_BODY_LENGTH = 6000;

export const feedbackCategories = [
  "bug",
  "missing_capability",
  "confusing_tool",
  "data_quality",
  "other",
] as const;

export const feedbackShape = {
  category: z.enum(feedbackCategories).describe("Kind of feedback."),
  tool: z.string().optional().describe("Name of the tool the feedback is about, if any."),
  summary: z.string().min(1).max(120).describe("One-line summary, used as the issue title."),
  details: z
    .string()
    .min(1)
    .max(4000)
    .describe("What you tried, what happened, and what would have helped."),
};

export type Feedback = {
  category: (typeof feedbackCategories)[number];
  tool?: string;
  summary: string;
  details: string;
};

export function feedbackTitle(feedback: Feedback): string {
  return `[agent feedback] ${feedback.summary}`;
}

export function feedbackBody(feedback: Feedback, serverVersion: string): string {
  return [
    `**Category:** ${feedback.category}`,
    `**Tool:** ${feedback.tool ?? "n/a"}`,
    `**Server version:** ${serverVersion}`,
    "",
    feedback.details,
    "",
    "_Submitted by an agent via the submit_feedback tool._",
  ].join("\n");
}

export function newIssueUrl(title: string, body: string): string {
  const truncatedBody =
    body.length > MAX_URL_BODY_LENGTH ? `${body.slice(0, MAX_URL_BODY_LENGTH)}\n\n…(truncated)` : body;
  const query = new URLSearchParams({ title, body: truncatedBody });
  return `https://github.com/${FEEDBACK_REPO}/issues/new?${query.toString()}`;
}

export function isGhSubmissionEnabled(): boolean {
  return process.env.ALTDMP_FEEDBACK_GH === "1";
}

export async function createIssueWithGh(title: string, body: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "gh",
    ["issue", "create", "--repo", FEEDBACK_REPO, "--title", title, "--body", body],
    { timeout: GH_TIMEOUT_MS },
  );
  return stdout.trim();
}
