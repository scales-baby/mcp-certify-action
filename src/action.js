import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { postComment } from "./comment.js";
import { hider, privateParts } from "./private.js";

const CERTIFIER = "https://github.com/scales-baby/mcp-connector-certifier";
const RELEASE = { version: "1.2.0", sha256: "22191a512b9cb4aabda3c96bdd222ab6f9af00372689ed832f6210fb8a32838c" };
const NEST = "https://nest.scales.baby";
const CHECKER = `${NEST}/mcp-checker/`;
const README = "https://github.com/scales-baby/mcp-certify-action";

// ---------- inputs ----------

export function readInputs(env) {
  const get = (name, fallback = "") => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim() || fallback;
  const flag = (name, fallback) => {
    const text = get(name, fallback).toLowerCase();
    if (text !== "true" && text !== "false") throw new Error(`${name} must be true or false.`);
    return text === "true";
  };
  const url = get("url");
  if (!url) throw new Error("url is required, for example https://mcp.example.com/mcp");
  const minScore = get("min-score", "80");
  if (!/^\d{1,3}$/.test(minScore) || Number(minScore) > 100) throw new Error("min-score must be a whole number from 0 to 100.");
  return {
    url,
    failOnWarn: flag("fail-on-warn", "false"),
    minScore: Number(minScore),
    directoryCheck: flag("directory-check", "false"),
    postSummary: flag("post-summary", "true"),
    commentOnPr: flag("comment-on-pr", "false"),
    githubToken: get("github-token"),
  };
}

// ---------- certifier ----------

export function verify(bytes, sha256 = RELEASE.sha256) {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("The certifier download does not match its pinned SHA-256, so it was not run.");
  return bytes;
}

async function download(url, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt === tries) throw new Error(`Could not download the certifier from ${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 1_000));
    }
  }
}

export async function loadCertifier(temp = tmpdir(), { version, sha256 } = RELEASE) {
  const bytes = verify(await download(`${CERTIFIER}/releases/download/v${version}/mcp-connector-certifier-${version}.tgz`), sha256);
  const dir = mkdtempSync(join(temp, "mcp-certify-"));
  try {
    writeFileSync(join(dir, "certifier.tgz"), bytes);
    // A relative name, because some Windows builds of tar read "C:" as a host.
    execFileSync("tar", ["-xzf", "certifier.tgz"], { cwd: dir });
    return await import(pathToFileURL(join(dir, "package", "dist", "certifier.js")).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- result ----------

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function judge(report, { failOnWarn, minScore }) {
  const total = (status) => report.results.filter((r) => r.status === status).length;
  const [passed, failed, warnings, blocked] = ["pass", "fail", "warn", "blocked"].map(total);
  const ran = passed + failed + warnings;
  // 100 is only for a clean run, never the result of rounding.
  const score = ran === 0 ? 0 : passed === ran ? 100 : Math.min(99, Math.round((100 * (passed + warnings / 2)) / ran));
  const reasons = [];
  if (ran === 0) reasons.push("no checks ran");
  if (failed) reasons.push(`${count(failed, "check")} failed`);
  if (failOnWarn && warnings) reasons.push(`${count(warnings, "warning")} with fail-on-warn on`);
  if (score < minScore) reasons.push(`score ${score} is below min-score ${minScore}`);
  return { score, status: reasons.length ? "fail" : "pass", passed, failed, warnings, blocked, reasons };
}

// ---------- report ----------

// Details can quote the server. Entities keep that text from turning into Markdown, HTML, links or mentions.
const plain = (text) =>
  String(text)
    .replace(/\s+/g, " ")
    .slice(0, 800)
    .replace(/[\\`*_{}[\]<>()#+!|~&$:@]|(?<=www)\./gi, (c) => `&#${c.charCodeAt(0)};`)
    // GitHub looks for @names, emails and issues after it decodes entities. An invisible joiner stops that.
    .replace(/&#(?:35|64);|\/(?=(?:issues|pull|discussions)\/\d)/gi, "$&&#8288;");

// Opens the checker with the address filled in. An address that is local or may hold a secret is left out.
export function checkerLink({ endpoint, local }) {
  if (local || !endpoint.startsWith("https://") || endpoint.length > 2_000 || privateParts(endpoint).length) return CHECKER;
  return `${CHECKER}?url=${encodeURIComponent(endpoint).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

// The same five signals as the certifier's --summary.
const DISCOVERY = ["oauth.challenge", "oauth.resource_metadata", "oauth.server_metadata", "oauth.pkce_advertised", "oauth.registration"];
const LABELS = { fail: "❌ Fail", warn: "⚠️ Warn", pass: "✅ Pass", blocked: "➖ Not run", na: "➖ Not needed" };

const table = (results) => [
  "| Result | Check | Details |",
  "| --- | --- | --- |",
  ...results.map((r) => `| ${LABELS[r.status]} | ${plain(r.title)} | ${r.status === "pass" ? "" : `${plain(r.detail)} `}[Rule](${r.source}) |`),
];
const folded = (title, lines) => ["", `<details><summary>${title}</summary>`, "", ...lines, "", "</details>"];

function readiness({ ready, passed, failed, warnings, blocked, checks }, { short, hide }) {
  const results = checks.map((c) => ({ ...c, title: hide(c.title), detail: hide(c.detail) }));
  const fine = results.filter((r) => r.status === "pass" || r.status === "na");
  const problems = ["fail", "warn", "blocked"].flatMap((status) => results.filter((r) => r.status === status));
  const lines = ["", "### Directory readiness", "", `**${ready ? "✅ Ready" : "❌ Not ready"}**: ${passed} passed, ${failed} failed, ${count(warnings, "warning")}.`];
  if (blocked) lines.push(`${count(blocked, "check")} could not run, so this server is not proven ready.`);
  if (!short) {
    if (problems.length) lines.push("", ...table(problems));
    if (fine.length) lines.push(...folded(`${count(fine.length, "readiness check")} passed${fine.some((r) => r.status === "na") ? " or not needed" : ""}`, table(fine)));
  }
  lines.push("", `This is a quick signed-out check. It does not cover your tools or change the score. Anthropic makes the final call. [What it means](${README}#check-directory-readiness)`);
  return lines;
}

// Text is hidden before it is escaped, because escaping changes how a secret looks.
export function summarize(report, result, { short = false, hide = hider(privateParts(report.endpoint)), directory } = {}) {
  // The certifier names its own command line option here, which this action always sets.
  const detail = (r) => hide(r.detail).replace("Skipped because of --no-register", "This action never registers OAuth clients.");
  const results = report.results.map((r) => ({ ...r, title: hide(r.title), detail: detail(r) }));
  const link = checkerLink(report);
  const lines = [`## ${result.status === "pass" ? "✅ MCP check passed" : "❌ MCP check failed"}: ${result.score}/100`, "", `Server: ${plain(hide(report.endpoint))}`, ""];
  if (result.reasons.length) lines.push(`Why it failed: ${result.reasons.join(", ")}.`, "");
  lines.push(`${result.passed} passed, ${result.failed} failed, ${count(result.warnings, "warning")}.`);
  if (result.blocked) lines.push(`${count(result.blocked, "check")} could not run and ${result.blocked === 1 ? "is" : "are"} not in the score.`);
  lines.push("", `**[Open this server in the free Nest checker](${link})**`);
  if (directory) lines.push(...readiness(directory, { short, hide }));

  const discovery = results.filter((r) => DISCOVERY.includes(r.id));
  if (discovery.length) {
    lines.push("", "### OAuth discovery", "");
    if (discovery.every((r) => r.status === "na")) lines.push("This server answers without sign-in, so it needs no OAuth discovery.");
    else lines.push(...table(discovery));
  }

  const others = results.filter((r) => !DISCOVERY.includes(r.id));
  const problems = ["fail", "warn"].flatMap((status) => others.filter((r) => r.status === status));
  const passes = others.filter((r) => r.status === "pass");
  if (short) lines.push("", "The other checks do not fit in a comment. The run lists them all.");
  else {
    if (problems.length) lines.push("", "### Other problems", "", ...table(problems));
    if (passes.length) lines.push(...folded(`${count(passes.length, "other check")} passed`, table(passes)));
    if (result.blocked) {
      const why = new Map();
      for (const r of results) if (r.status === "blocked") why.set(r.detail, (why.get(r.detail) ?? 0) + 1);
      const reasons = [...why].map(([detail, n]) => `- ${count(n, "check")}: ${plain(detail)}`);
      lines.push(...folded(`${count(result.blocked, "check")} could not run`, [...reasons, "", `[How to run more of them](${README}#check-your-tools-too)`]));
    }
  }

  // Nobody wants a badge that says 0.
  if (result.score > 0) {
    const badge = `[![Nest MCP Checker: ${result.score}/100](${NEST}/api/mcp-badge?score=${result.score})](${link})`;
    lines.push("", "### Badge for your README", "", badge, "", "```markdown", badge, "```", "", `It keeps this score until you change it. [Use one that follows your latest run](${README}#add-the-badge).`);
  }
  lines.push("", `[See what every check means](${CERTIFIER}#every-check)`, "");
  return lines.join("\n");
}

const summarizeError = (message) => `## ❌ MCP check could not run\n\n${plain(message)}\n\n[Debug your server in your browser](${CHECKER})\n`;

// ---------- run ----------

const annotate = (level, message) => `::${level} title=MCP check::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;

function publish(env, { score, status, passed, failed, warnings, blocked }, directory, summary) {
  const outputs = { score, status, passed, failed, warnings, blocked, "directory-ready": directory ? directory.ready === true : "skipped" };
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join(""));
  if (env.GITHUB_STEP_SUMMARY && summary) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
}

// Returns the exit code: 0 when the server passed, 1 for anything else.
export async function run(env, { load = loadCertifier, print: write = console.log } = {}) {
  const token = env.MCP_CERTIFIER_TOKEN?.trim();
  const githubToken = env["INPUT_GITHUB-TOKEN"]?.trim();
  const secrets = [token, githubToken, ...privateParts(env.INPUT_URL?.trim())];
  let hide = hider(secrets);
  const print = (line) => write(hide(line));
  // Used when the inputs are wrong. The comment still has to replace an old pass.
  let inputs = { postSummary: true, commentOnPr: /^true$/i.test(env["INPUT_COMMENT-ON-PR"]?.trim()), githubToken };
  let result = { score: 0, status: "error", passed: 0, failed: 0, warnings: 0, blocked: 0 };
  let directory;
  let problem;
  let render;
  try {
    inputs = readInputs(env);
    const { certify, format, directoryCheck, formatDirectory } = await load(env.RUNNER_TEMP);
    // The log can quote the server, so the runner must not read commands from it.
    const resume = randomUUID();
    let report;
    print(`::stop-commands::${resume}`);
    try {
      // Registering clients on every CI run would fill up the server, so that stays off.
      report = await certify({ url: inputs.url, token: token || undefined, noRegister: true, log: print });
      // A redirect can lead to an address with other private parts.
      hide = hider([...secrets, ...privateParts(report.endpoint)]);
      print(format(report));
      if (inputs.directoryCheck) {
        // The same as --directory-check on the command line, which never sees the token. It judges one
        // exact address, so it gets the one that answered: "url" can be a bare host or redirect.
        const readyReport = await directoryCheck(report.endpoint);
        print(`\n${formatDirectory(readyReport)}`);
        directory = readyReport.directoryCheck;
      }
    } finally {
      print(`::${resume}::`);
    }
    result = judge(report, inputs);
    print(`Score: ${result.score}/100`);
    render = (short) => summarize(report, result, { short, hide, directory });
    if (result.status === "fail") problem = `MCP check failed: ${result.reasons.join(", ")}.`;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    problem = `MCP check could not run: ${message}`;
    render = () => summarizeError(hide(message));
  }
  publish(env, result, directory, inputs.postSummary && render(false));
  // The comment is an extra. When it fails, the result of the check still stands.
  if (inputs.commentOnPr) {
    try {
      const done = await postComment(env, inputs.githubToken, render);
      print(done === "none" ? "This run is not for a pull request, so there is no comment." : `Pull request comment ${done}.`);
    } catch (e) {
      print(annotate("warning", `Could not comment on the pull request: ${e.message}. The job needs "pull-requests: write", which GitHub does not give to pull requests from forks.`));
    }
  }
  if (!problem) return 0;
  print(annotate("error", problem));
  return 1;
}
