import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { judge, loadCertifier, readInputs, run, summarize, verify } from "../src/action.js";
import { startServer } from "./server.js";

const LENIENT = { failOnWarn: false, minScore: 0 };
const SOURCE = "https://example.com/rule";
// report({ pass: 3, fail: 1 }) has four results.
const report = (counts, more = {}) => ({
  endpoint: "https://mcp.example.com/mcp",
  results: Object.entries(counts).flatMap(([status, n]) => Array.from({ length: n }, (_, i) => ({ id: `${status}.${i}`, title: `${status} ${i}`, status, detail: `${status} detail`, source: SOURCE }))),
  ...more,
});

const dir = mkdtempSync(join(tmpdir(), "mcp-certify-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let runs = 0;
// Runs the action in this process with real output files, the way a job does.
async function action(inputs, load) {
  const files = { GITHUB_OUTPUT: join(dir, `output-${++runs}`), GITHUB_STEP_SUMMARY: join(dir, `summary-${runs}`) };
  for (const file of Object.values(files)) writeFileSync(file, "");
  const log = [];
  const env = { ...files, ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k.startsWith("MCP_") ? k : `INPUT_${k.toUpperCase()}`, v])) };
  const code = await run(env, { load, print: (line) => log.push(line) });
  return { code, log: log.join("\n"), summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"), outputs: Object.fromEntries(readFileSync(files.GITHUB_OUTPUT, "utf8").trim().split("\n").map((l) => l.split("="))) };
}
const fake = (result, seen = {}) => async () => ({ certify: async (options) => (Object.assign(seen, options), result), format: () => "report text" });

describe("inputs", () => {
  const read = (inputs) => readInputs(Object.fromEntries(Object.entries({ url: "https://a.example/mcp", ...inputs }).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])));

  test("defaults", () => assert.deepEqual(read({}), { url: "https://a.example/mcp", failOnWarn: false, minScore: 80, postSummary: true }));
  test("defaults match action.yml", () => {
    const yml = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
    const declared = Object.fromEntries([...yml.matchAll(/^ {2}([a-z-]+):\n {4}description: .+\n {4}default: "(.+)"$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(declared, { "fail-on-warn": "false", "min-score": "80", "post-summary": "true" });
    assert.deepEqual(read(declared), read({}));
  });
  test("values are trimmed and true or false can be any case", () =>
    assert.deepEqual(read({ url: " https://b.example/mcp ", "fail-on-warn": "TRUE", "min-score": " 95 ", "post-summary": "False" }), { url: "https://b.example/mcp", failOnWarn: true, minScore: 95, postSummary: false }));
  test("empty values use the defaults", () => assert.deepEqual(read({ "fail-on-warn": "", "min-score": "", "post-summary": "" }), read({})));
  test("a missing url is refused", () => assert.throws(() => read({ url: "  " }), /url is required/));
  for (const bad of ["101", "-1", "80.5", "eighty", "1e1"]) test(`min-score ${bad} is refused`, () => assert.throws(() => read({ "min-score": bad }), /whole number from 0 to 100/));
  for (const name of ["fail-on-warn", "post-summary"]) test(`${name} yes is refused`, () => assert.throws(() => read({ [name]: "yes" }), new RegExp(`${name} must be true or false`)));
});

describe("score and result", () => {
  const cases = [
    ["all passed", { pass: 5 }, LENIENT, 100, "pass"],
    ["a warning counts as half", { pass: 3, warn: 1 }, LENIENT, 88, "pass"],
    ["blocked and not applicable checks are left out", { pass: 4, blocked: 40, na: 9 }, LENIENT, 100, "pass"],
    ["one warning in 400 never rounds up to 100", { pass: 399, warn: 1 }, LENIENT, 99, "pass"],
    ["any failed check fails, even above min-score", { pass: 19, fail: 1 }, { failOnWarn: false, minScore: 80 }, 95, "fail"],
    ["a score equal to min-score passes", { pass: 3, warn: 2 }, { failOnWarn: false, minScore: 80 }, 80, "pass"],
    ["a score one below min-score fails", { pass: 3, warn: 2 }, { failOnWarn: false, minScore: 81 }, 80, "fail"],
    ["fail-on-warn fails on one warning", { pass: 19, warn: 1 }, { failOnWarn: true, minScore: 80 }, 98, "fail"],
    ["fail-on-warn passes with no warnings", { pass: 19 }, { failOnWarn: true, minScore: 100 }, 100, "pass"],
    ["nothing ran is never a pass", { blocked: 57 }, LENIENT, 0, "fail"],
  ];
  for (const [name, counts, inputs, score, status] of cases)
    test(name, () => {
      const result = judge(report(counts), inputs);
      assert.deepEqual([result.score, result.status], [score, status]);
      assert.equal(result.reasons.length > 0, status === "fail");
    });
});

describe("job summary", () => {
  const show = (r, inputs = LENIENT) => summarize(r, judge(r, inputs));

  test("a pass has a heading, a table and the checker link", () => {
    const text = show(report({ pass: 2 }));
    assert.match(text, /^## ✅ MCP check passed: 100\/100\n/);
    assert.match(text, /\n\| Result \| Check \| Details \|\n\| --- \| --- \| --- \|\n\| ✅ Pass \| pass 0 \| \[Rule\]\(https:\/\/example\.com\/rule\) \|\n/);
    assert.ok(text.includes("(https://nest.scales.baby/mcp-checker#https%3A%2F%2Fmcp.example.com%2Fmcp)"));
    assert.ok(!text.includes("could not run"));
  });
  test("a failure says why, with failures first and then warnings", () => {
    const text = show(report({ pass: 1, warn: 1, fail: 1 }), { failOnWarn: true, minScore: 80 });
    assert.match(text, /^## ❌ MCP check failed: 50\/100\n/);
    assert.ok(text.includes("Why it failed: 1 check failed, 1 warning with fail-on-warn on, score 50 is below min-score 80."));
    assert.deepEqual([...text.matchAll(/^\| (\S+) /gm)].map((m) => m[1]).slice(2), ["❌", "⚠️", "✅"]);
  });
  test("checks that could not run are counted and explained", () => {
    const text = show(report({ pass: 1, blocked: 3 }));
    assert.ok(text.includes("3 checks could not run and are not in the score."));
    assert.ok(text.includes("- 3 checks: blocked detail"));
  });
  test("text from the server cannot add links, HTML or table cells", () => {
    const r = report({ fail: 1 });
    r.results[0].detail = "a | b\n| x | <img src=x> [click](https://bad.example) `code` ![i](https://bad.example/i.png)";
    const row = show(r).split("\n").find((l) => l.startsWith("| ❌"));
    assert.equal(row.split("|").length, 5);
    assert.doesNotMatch(row.replace(`[Rule](${SOURCE})`, ""), /[<>[\]`!]|https:\/\//);
  });
  test("brackets in the address cannot break the checker link", () => assert.ok(show(report({ pass: 1 }, { endpoint: "https://mcp.example.com/a)b" })).includes("#https%3A%2F%2Fmcp.example.com%2Fa%29b)")));
  test("a local address is not sent to the hosted checker", () => assert.ok(show(report({ pass: 1 }, { endpoint: "http://localhost:3000/mcp" })).includes("(https://nest.scales.baby/mcp-checker)")));
});

describe("run", () => {
  test("a pass exits 0 and sets every output", async () => {
    const { code, outputs, log } = await action({ url: "https://a.example/mcp" }, fake(report({ pass: 9, warn: 1, blocked: 4 })));
    assert.equal(code, 0);
    assert.deepEqual(outputs, { score: "95", status: "pass", passed: "9", failed: "0", warnings: "1", blocked: "4" });
    assert.ok(!log.includes("::error"));
  });
  test("a score below min-score exits 1 with an annotation", async () => {
    const { code, outputs, log } = await action({ url: "https://a.example/mcp", "min-score": "96" }, fake(report({ pass: 9, warn: 1 })));
    assert.equal(code, 1);
    assert.equal(outputs.status, "fail");
    assert.match(log, /^::error title=MCP check::MCP check failed: score 95 is below min-score 96\.$/m);
  });
  test("post-summary false writes no summary", async () => {
    assert.equal((await action({ url: "https://a.example/mcp", "post-summary": "false" }, fake(report({ pass: 1 })))).summary, "");
    assert.equal((await action({ url: "nope", "post-summary": "false" }, async () => { throw new Error("no"); })).summary, "");
  });
  test("it never registers OAuth clients, and passes on the access token", async () => {
    const seen = {};
    await action({ url: "https://a.example/mcp", MCP_CERTIFIER_TOKEN: "test-value" }, fake(report({ pass: 1 }), seen));
    assert.deepEqual([seen.noRegister, seen.token, seen.login, seen.allowWrites], [true, "test-value", undefined, undefined]);
  });
  test("the runner reads no commands while the report prints", async () => {
    const { log } = await action({ url: "https://a.example/mcp" }, fake(report({ pass: 1 })));
    const [, key] = log.match(/^::stop-commands::([0-9a-f-]{36})\nreport text\n/m);
    assert.ok(log.includes(`report text\n::${key}::\n`));
  });
  test("a crash turns commands back on, exits 1 and reports an error", async () => {
    const load = async () => ({ certify: async () => { throw new Error("50% done\nthen it broke"); }, format: String });
    const { code, outputs, log, summary } = await action({ url: "https://a.example/mcp" }, load);
    assert.equal(code, 1);
    assert.equal(outputs.status, "error");
    assert.match(log, /::[0-9a-f-]{36}::\n::error title=MCP check::MCP check could not run: 50%25 done%0Athen it broke$/);
    assert.match(summary, /^## ❌ MCP check could not run\n\n50% done then it broke\n/);
  });
  test("bad inputs stop before anything is downloaded", async () => {
    const { code, outputs } = await action({ url: "" }, () => assert.fail("downloaded"));
    assert.deepEqual([code, outputs.status], [1, "error"]);
  });
});

describe("with the real certifier", () => {
  let certifier;
  const load = async () => certifier;
  before(async () => (certifier = await loadCertifier()));
  const against = async (t, change, inputs = {}) => {
    const server = await startServer({ change });
    t.after(server.close);
    return action({ url: server.url, ...inputs }, load);
  };

  test("a changed download is refused", () => assert.throws(() => verify(Buffer.from("something else")), /does not match its pinned SHA-256/));
  test("a good server scores 100", async (t) => {
    const { code, outputs } = await against(t, undefined, { "fail-on-warn": "true", "min-score": "100" });
    assert.equal(code, 0);
    assert.deepEqual({ ...outputs, passed: Number(outputs.passed) > 30 }, { score: "100", status: "pass", passed: true, failed: "0", warnings: "0", blocked: "0" });
  });
  test("a tool with no title fails, though the score is above min-score", async (t) => {
    const { code, outputs, summary } = await against(t, (tool) => delete tool.title);
    assert.equal(code, 1);
    assert.equal(outputs.failed, "1");
    assert.ok(Number(outputs.score) > 80);
    assert.match(summary, /\| ❌ Fail \| Every tool has a title \| .*list&#95;harbours has no title/);
  });
  test("a warning passes by default and fails with fail-on-warn", async (t) => {
    const codeLikeTitle = (tool) => (tool.title = "list_harbours");
    const normal = await against(t, codeLikeTitle);
    assert.deepEqual([normal.code, normal.outputs.warnings, normal.outputs.failed], [0, "1", "0"]);
    assert.equal((await against(t, codeLikeTitle, { "fail-on-warn": "true" })).code, 1);
  });
  test("a server that does not answer fails", async () => {
    const server = await startServer();
    server.close();
    const { code, outputs } = await action({ url: server.url }, load);
    assert.deepEqual([code, outputs.status, outputs.score], [1, "fail", "0"]);
  });
  test("a plain http address is refused", async () => {
    const { code, outputs, summary } = await action({ url: "http://mcp.example.com/mcp" }, load);
    assert.deepEqual([code, outputs.status], [1, "error"]);
    assert.match(summary, /must be a full https address/);
  });
  test("the entry file sets the exit code of the process", () => {
    const entry = new URL("../src/index.js", import.meta.url);
    const result = spawnSync(process.execPath, [fileURLToPath(entry)], { env: { ...process.env, INPUT_URL: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error title=MCP check::MCP check could not run: url is required/);
  });
});
