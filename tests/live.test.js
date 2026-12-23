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
    env: { ...process.env, INPUT_URL: "https://nest.scales.baby", "INPUT_FAIL-ON-WARN": "true", "INPUT_MIN-SCORE": "100", MCP_CERTIFIER_TOKEN: "", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    encoding: "utf8",
  });
  const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((l) => l.split("=")));
  t.diagnostic(JSON.stringify(outputs));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual([outputs.score, outputs.status, outputs.failed, outputs.warnings], ["100", "pass", "0", "0"]);
  // The counts have to match what the certifier itself printed.
  const [, passed, blocked] = result.stdout.match(/^(\d+) passed, 0 failed, 0 warnings, (\d+) blocked/m);
  assert.deepEqual([outputs.passed, outputs.blocked], [passed, blocked]);
  const table = readFileSync(summary, "utf8");
  assert.equal(table.match(/^\| ✅ Pass \|/gm).length, Number(passed));
  assert.ok(table.includes("https://nest.scales.baby/mcp-checker#"));
});
