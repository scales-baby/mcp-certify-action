// Keeps one comment on the pull request up to date.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// GitHub refuses comments over 65,536 characters.
const MAX_COMMENT = 60_000;

const FIND = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id
    comments(first: 100, after: $after) { nodes { id body viewerDidAuthor } pageInfo { hasNextPage endCursor } }
  } }
}`;
const CREATE = "mutation($id: ID!, $body: String!) { addComment(input: { subjectId: $id, body: $body }) { clientMutationId } }";
const UPDATE = "mutation($id: ID!, $body: String!) { updateIssueComment(input: { id: $id, body: $body }) { clientMutationId } }";

// Named after the step, not the server, because preview addresses change on every push.
export const marker = (env) => `<!-- mcp-certify-action:${createHash("sha256").update([env.GITHUB_WORKFLOW, env.GITHUB_JOB, env.GITHUB_ACTION].join("\n")).digest("hex").slice(0, 16)} -->`;

function pullRequest(env) {
  if (!env.GITHUB_EVENT_PATH) return null;
  const { pull_request: pr, issue } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  if (pr) return { number: pr.number, sha: pr.head?.sha };
  return issue?.pull_request ? { number: issue.number } : null;
}

function footer(env, sha) {
  const run = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  return `<sub>From [this run](${run})${sha ? ` for ${sha.slice(0, 7)}` : ""}. The next run updates this comment.</sub>\n`;
}

// render(short) returns the report. Says what happened: created, updated, or none outside a pull request.
export async function postComment(env, token, render) {
  const pr = pullRequest(env);
  if (!pr) return "none";
  if (!token) throw new Error("github-token is empty");

  const graphql = async (query, variables) => {
    const res = await fetch(env.GITHUB_GRAPHQL_URL || "https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "mcp-certify-action" },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const reply = await res.json().catch(() => null);
    const problem = reply?.errors?.[0]?.message ?? reply?.message;
    if (!res.ok || problem || !reply?.data) throw new Error(problem ?? `HTTP ${res.status}`);
    return reply.data;
  };

  const mark = marker(env);
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  let id;
  let ours;
  for (let after = null; !ours; ) {
    const found = (await graphql(FIND, { owner, name, number: pr.number, after })).repository?.pullRequest;
    if (!found) throw new Error(`pull request ${pr.number} was not found`);
    id = found.id;
    // Anyone can paste the marker, so only a comment by this token's own account counts.
    ours = found.comments.nodes.find((c) => c.viewerDidAuthor && c.body.startsWith(mark));
    if (!found.comments.pageInfo.hasNextPage) break;
    after = found.comments.pageInfo.endCursor;
  }

  const build = (short) => `${mark}\n${render(short)}\n${footer(env, pr.sha)}`;
  const full = build(false);
  const body = full.length > MAX_COMMENT ? build(true) : full;
  await (ours ? graphql(UPDATE, { id: ours.id, body }) : graphql(CREATE, { id, body }));
  return ours ? "updated" : "created";
}
