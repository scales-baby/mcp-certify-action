// Runs the action the way a job does, against a real public server.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("https://nest.scales.baby passes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-certify-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [output, summary] = ["output", "summary"].map((name) => join(dir, name));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/index.js", import.meta.url))], {
    env: { ...process.env, INPUT_URL: "https://nest.scales.baby", "INPUT_FAIL-ON-WARN": "true", "INPUT_MIN-SCORE": "100", "INPUT_DIRECTORY-CHECK": "true", MCP_CERTIFIER_TOKEN: "", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    encoding: "utf8",
  });
  const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((l) => l.split("=")));
  t.diagnostic(JSON.stringify(outputs));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual([outputs.score, outputs.status, outputs.failed, outputs.warnings, outputs["directory-ready"]], ["100", "pass", "0", "0", "true"]);
  // The counts have to match what the certifier itself printed.
  const [, passed, blocked] = result.stdout.match(/^(\d+) passed, 0 failed, 0 warnings, (\d+) blocked/m);
  assert.deepEqual([outputs.passed, outputs.blocked], [passed, blocked]);
  const whole = readFileSync(summary, "utf8");
  const [start, end] = ["### Directory readiness", "### OAuth discovery"].map((heading) => whole.indexOf(heading));
  assert.match(whole.slice(start, end), /^### Directory readiness\n\n\*\*✅ Ready\*\*: \d passed, 0 failed, /);
  const table = whole.slice(0, start) + whole.slice(end);
  assert.equal(table.match(/^\| ✅ Pass \|/gm).length, Number(passed));
  assert.ok(table.includes("### OAuth discovery\n\n| Result |"));
  assert.ok(table.includes("```markdown\n[![Nest MCP Checker: 100/100](https://nest.scales.baby/api/mcp-badge?score=100)](https://nest.scales.baby/mcp-checker/?url=https%3A%2F%2Fnest.scales.baby%2Fmcp)\n```"));
});

test("the badge and the checker link in the report work", async () => {
  const badge = await fetch("https://nest.scales.baby/api/mcp-badge?score=88");
  assert.equal(badge.status, 200);
  assert.match(badge.headers.get("content-type"), /^image\/svg\+xml/);
  assert.match(await badge.text(), /88 out of 100/);
  const page = await fetch("https://nest.scales.baby/mcp-checker/?url=https%3A%2F%2Fnest.scales.baby", { redirect: "manual" });
  assert.equal(page.status, 200);
});
