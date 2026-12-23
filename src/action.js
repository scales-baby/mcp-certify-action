import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CERTIFIER = "https://github.com/scales-baby/mcp-connector-certifier";
const RELEASE = `${CERTIFIER}/releases/download/v1.0.0/mcp-connector-certifier-1.0.0.tgz`;
const RELEASE_SHA256 = "495f7de7dd84e76c0850708e9095c059c056adf3b3477115120dafcec91950ce";
const CHECKER = "https://nest.scales.baby/mcp-checker";
const MORE_CHECKS = "https://github.com/scales-baby/mcp-certify-action#check-your-tools-too";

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
  return { url, failOnWarn: flag("fail-on-warn", "false"), minScore: Number(minScore), postSummary: flag("post-summary", "true") };
}

// ---------- certifier ----------

export function verify(bytes, sha256 = RELEASE_SHA256) {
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

export async function loadCertifier(temp = tmpdir()) {
  const bytes = verify(await download(RELEASE));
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

// ---------- job summary ----------

// Details can quote the server. Entities keep that text from becoming links, images, HTML or new table cells.
const plain = (text) =>
  String(text)
    .replace(/\s+/g, " ")
    .slice(0, 800)
    .replace(/[\\`*_{}[\]<>()#+!|~&$:@]/g, (c) => `&#${c.charCodeAt(0)};`);

// The checker page fills in the address after the "#", which browsers never send to a server.
function checkerLink(endpoint) {
  if (!endpoint.startsWith("https://")) return CHECKER;
  return `${CHECKER}#${encodeURIComponent(endpoint).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
}

const ROWS = [
  ["fail", "❌ Fail"],
  ["warn", "⚠️ Warn"],
  ["pass", "✅ Pass"],
];

export function summarize(report, result) {
  const lines = [
    `## ${result.status === "pass" ? "✅ MCP check passed" : "❌ MCP check failed"}: ${result.score}/100`,
    "",
    `Server: ${plain(report.endpoint)}`,
    "",
  ];
  if (result.reasons.length) lines.push(`Why it failed: ${result.reasons.join(", ")}.`, "");
  lines.push(`${result.passed} passed, ${result.failed} failed, ${count(result.warnings, "warning")}.`);
  if (result.blocked) lines.push(`${count(result.blocked, "check")} could not run and ${result.blocked === 1 ? "is" : "are"} not in the score.`);
  lines.push("", "| Result | Check | Details |", "| --- | --- | --- |");
  for (const [status, label] of ROWS)
    for (const r of report.results.filter((r) => r.status === status)) lines.push(`| ${label} | ${plain(r.title)} | ${status === "pass" ? "" : `${plain(r.detail)} `}[Rule](${r.source}) |`);
  if (result.blocked) {
    const why = new Map();
    for (const r of report.results) if (r.status === "blocked") why.set(r.detail, (why.get(r.detail) ?? 0) + 1);
    lines.push("", `<details><summary>${count(result.blocked, "check")} could not run</summary>`, "");
    for (const [detail, n] of why) lines.push(`- ${count(n, "check")}: ${plain(detail)}`);
    lines.push("", `[How to run more of them](${MORE_CHECKS})`, "", "</details>");
  }
  lines.push("", `[Debug this server in your browser](${checkerLink(report.endpoint)}) or [see what every check means](${CERTIFIER}#every-check).`, "");
  return lines.join("\n");
}

const summarizeError = (message) => `## ❌ MCP check could not run\n\n${plain(message)}\n\n[Debug your server in your browser](${CHECKER})\n`;

// ---------- run ----------

const annotate = (message) => `::error title=MCP check::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;

function publish(env, { score, status, passed, failed, warnings, blocked }, summary) {
  const outputs = { score, status, passed, failed, warnings, blocked };
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join(""));
  if (env.GITHUB_STEP_SUMMARY && summary) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
}

// Returns the exit code: 0 when the server passed, 1 for anything else.
export async function run(env, { load = loadCertifier, print = console.log } = {}) {
  let postSummary = true;
  try {
    const inputs = readInputs(env);
    postSummary = inputs.postSummary;
    const { certify, format } = await load(env.RUNNER_TEMP);
    // The log can quote the server, so the runner must not read commands from it.
    const resume = randomUUID();
    let report;
    print(`::stop-commands::${resume}`);
    try {
      // Registering clients on every CI run would fill up the server, so that stays off.
      report = await certify({ url: inputs.url, token: env.MCP_CERTIFIER_TOKEN || undefined, noRegister: true, log: print });
      print(format(report));
    } finally {
      print(`::${resume}::`);
    }
    const result = judge(report, inputs);
    print(`Score: ${result.score}/100`);
    publish(env, result, postSummary && summarize(report, result));
    if (result.status === "pass") return 0;
    print(annotate(`MCP check failed: ${result.reasons.join(", ")}.`));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    print(annotate(`MCP check could not run: ${message}`));
    publish(env, { score: 0, status: "error", passed: 0, failed: 0, warnings: 0, blocked: 0 }, postSummary && summarizeError(message));
  }
  return 1;
}
