import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkerLink, judge, loadCertifier, readInputs, run, summarize, verify } from "../src/action.js";
import { startServer } from "./server.js";

const LENIENT = { failOnWarn: false, minScore: 0 };
const SOURCE = "https://example.com/rule";
// report({ pass: 3, fail: 1 }) has four results.
const report = (counts, more = {}) => ({
  endpoint: "https://mcp.example.com/mcp",
  results: Object.entries(counts).flatMap(([status, n]) => Array.from({ length: n }, (_, i) => ({ id: `${status}.${i}`, title: `${status} ${i}`, status, detail: `${status} detail`, source: SOURCE }))),
  ...more,
});

// readiness({ pass: 7, fail: 1 }) is what the certifier's directory check returns for eight checks.
const readiness = (counts, more = {}) => {
  const n = (status) => counts[status] ?? 0;
  return { ready: n("fail") + n("blocked") === 0, passed: n("pass"), failed: n("fail"), warnings: n("warn"), blocked: n("blocked"), notApplicable: n("na"), checks: report(counts).results.map((r) => ({ ...r, title: `ready ${r.title}` })), ...more };
};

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
const fakeWith = (directory, { result = report({ pass: 4 }), seen = [] } = {}) => async () => ({
  ...(await fake(result)()),
  directoryCheck: async (...args) => (seen.push(args), { endpoint: args[0], directoryCheck: directory }),
  formatDirectory: () => "readiness text",
});

describe("inputs", () => {
  const read = (inputs) => readInputs(Object.fromEntries(Object.entries({ url: "https://a.example/mcp", ...inputs }).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])));

  test("defaults", () => assert.deepEqual(read({}), { url: "https://a.example/mcp", failOnWarn: false, minScore: 80, directoryCheck: false, postSummary: true, commentOnPr: false, githubToken: "" }));
  test("defaults match action.yml", () => {
    const yml = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
    const declared = Object.fromEntries([...yml.matchAll(/^ {2}([a-z-]+):\n {4}description: .+\n {4}default: "?(.+?)"?$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(declared, { "fail-on-warn": "false", "min-score": "80", "directory-check": "false", "post-summary": "true", "comment-on-pr": "false", "github-token": "${{ github.token }}" });
    assert.deepEqual(yml.slice(yml.indexOf("\noutputs:"), yml.indexOf("\nruns:")).match(/^ {2}[a-z-]+(?=:$)/gm).map((n) => n.trim()), ["score", "status", "passed", "failed", "warnings", "blocked", "directory-ready"]);
    assert.ok(existsSync(new URL(`../${yml.match(/^ {2}main: (.+)$/m)[1]}`, import.meta.url)));
    assert.deepEqual(read({ ...declared, "github-token": "" }), read({}));
  });
  test("values are trimmed and true or false can be any case", () =>
    assert.deepEqual(read({ url: " https://b.example/mcp ", "fail-on-warn": "TRUE", "min-score": " 95 ", "directory-check": " True ", "post-summary": "False", "comment-on-pr": "True", "github-token": " t " }), { url: "https://b.example/mcp", failOnWarn: true, minScore: 95, directoryCheck: true, postSummary: false, commentOnPr: true, githubToken: "t" }));
  test("empty values use the defaults", () => assert.deepEqual(read({ "fail-on-warn": "", "min-score": "", "directory-check": "", "post-summary": "", "comment-on-pr": "" }), read({})));
  test("a missing url is refused", () => assert.throws(() => read({ url: "  " }), /url is required/));
  for (const bad of ["101", "-1", "80.5", "eighty", "1e1"]) test(`min-score ${bad} is refused`, () => assert.throws(() => read({ "min-score": bad }), /whole number from 0 to 100/));
  for (const name of ["fail-on-warn", "directory-check", "post-summary", "comment-on-pr"]) test(`${name} yes is refused`, () => assert.throws(() => read({ [name]: "yes" }), new RegExp(`${name} must be true or false`)));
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

  const oauth = (statuses) => ({
    endpoint: "https://mcp.example.com/mcp",
    results: ["challenge", "resource_metadata", "server_metadata", "pkce_advertised", "registration"].map((id, i) => ({ id: `oauth.${id}`, title: `title of ${id}`, status: statuses[i], detail: `${id} detail`, source: SOURCE })),
  });
  const rows = (text) => text.split("\n").filter((l) => /^\| (❌|⚠️|✅|➖)/u.test(l));

  test("a pass has a heading, the counts and folded results", () => {
    const text = show(report({ pass: 2 }));
    assert.match(text, /^## ✅ MCP check passed: 100\/100\n/);
    assert.ok(text.includes("\n2 passed, 0 failed, 0 warnings.\n"));
    // GitHub only draws a table inside <details> when blank lines surround it.
    assert.ok(text.includes("\n<details><summary>2 other checks passed</summary>\n\n| Result | Check | Details |\n| --- | --- | --- |\n| ✅ Pass | pass 0 | [Rule](https://example.com/rule) |\n| ✅ Pass | pass 1 | [Rule](https://example.com/rule) |\n\n</details>\n"));
    assert.ok(!text.includes("could not run"));
  });
  test("OAuth discovery has its own table, in the order Claude looks things up", () => {
    const text = show(oauth(["pass", "fail", "warn", "pass", "blocked"]));
    const section = text.slice(text.indexOf("### OAuth discovery"), text.indexOf("<details>"));
    assert.deepEqual(rows(section), [
      `| ✅ Pass | title of challenge | [Rule](${SOURCE}) |`,
      `| ❌ Fail | title of resource&#95;metadata | resource&#95;metadata detail [Rule](${SOURCE}) |`,
      `| ⚠️ Warn | title of server&#95;metadata | server&#95;metadata detail [Rule](${SOURCE}) |`,
      `| ✅ Pass | title of pkce&#95;advertised | [Rule](${SOURCE}) |`,
      `| ➖ Not run | title of registration | registration detail [Rule](${SOURCE}) |`,
    ]);
    assert.equal(rows(text).length, 5, "no result is listed twice");
  });
  test("a server with no sign-in gets a sentence instead of an empty table", () => {
    const r = oauth(Array(5).fill("na"));
    r.results.push(...report({ pass: 1 }).results);
    const text = show(r);
    assert.ok(text.includes("### OAuth discovery\n\nThis server answers without sign-in"));
    assert.ok(!text.includes("Not needed"));
  });
  test("a failure says why, with failures first and then warnings", () => {
    const text = show(report({ pass: 1, warn: 1, fail: 1 }), { failOnWarn: true, minScore: 80 });
    assert.match(text, /^## ❌ MCP check failed: 50\/100\n/);
    assert.ok(text.includes("Why it failed: 1 check failed, 1 warning with fail-on-warn on, score 50 is below min-score 80."));
    assert.deepEqual(rows(text).map((l) => l.split(" ")[1]), ["❌", "⚠️", "✅"]);
  });
  test("checks that could not run are counted and explained", () => {
    const text = show(report({ pass: 1, blocked: 3 }));
    assert.ok(text.includes("3 checks could not run and are not in the score."));
    assert.ok(text.includes("- 3 checks: blocked detail"));
    assert.ok(show(report({ pass: 1, blocked: 1 })).includes("1 check could not run and is not in the score."));
  });
  test("the badge can be copied and links to the checker", () => {
    const text = show(report({ pass: 3, warn: 1 }));
    const badge = "[![Nest MCP Checker: 88/100](https://nest.scales.baby/api/mcp-badge?score=88)](https://nest.scales.baby/mcp-checker/?url=https%3A%2F%2Fmcp.example.com%2Fmcp)";
    assert.ok(text.includes(`\n${badge}\n\n\`\`\`markdown\n${badge}\n\`\`\`\n`));
    assert.ok(show(report({ pass: 1, fail: 9 })).includes("mcp-badge?score=10)"));
  });
  test("the links in the report lead somewhere", () => {
    const text = show(report({ pass: 1, blocked: 1 }));
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const anchors = [...text.matchAll(/mcp-certify-action#([a-z-]+)\)/g)].map((m) => m[1]);
    assert.equal(anchors.length, 2);
    for (const anchor of anchors) assert.ok([...readme.matchAll(/^#+ (.+)$/gm)].some((m) => m[1].toLowerCase().replaceAll(" ", "-") === anchor), anchor);
    assert.ok(text.includes("**[Open this server in the free Nest checker](https://nest.scales.baby/mcp-checker/?url=https%3A%2F%2Fmcp.example.com%2Fmcp)**"));
    assert.ok(text.includes("(https://github.com/scales-baby/mcp-connector-certifier#every-check)"));
  });
  test("very long text is cut", () => {
    const r = report({ fail: 1 });
    r.results[0].detail = "x".repeat(5_000);
    assert.ok(show(r).length < 2_500);
  });
  test("a score of 0 gets no badge", () => assert.ok(!show(report({ fail: 1 })).includes("mcp-badge")));
  test("text from the server cannot add links, HTML, mentions or table cells", () => {
    const r = report({ fail: 1, blocked: 1 });
    r.results[1].detail = r.results[0].detail = "a | b\n| x | <img src=x> [click](https://bad.example) `code` ![i](https://bad.example/i.png) www.bad.example @someone a@bad.example acme/tides#1 https://github.com/acme/tides/issues/1";
    const text = show(r);
    const row = text.split("\n").find((l) => l.startsWith("| ❌"));
    const item = text.split("\n").find((l) => l.startsWith("- 1 check: "));
    assert.ok(row.includes(item.slice("- 1 check: ".length)));
    assert.equal(row.split("|").length, 5);
    assert.doesNotMatch(row.replace(`[Rule](${SOURCE})`, "").replace(/&#\d+;/g, ""), /[<>[\]`!@#]|https:\/\/|www\./);
    assert.ok(row.includes("&#64;&#8288;someone a&#64;&#8288;bad.example acme/tides&#35;&#8288;1 https&#58;//github.com/acme/tides/&#8288;issues/1"));
  });
  test("the short report keeps the OAuth table and drops the rest", () => {
    const r = oauth(Array(5).fill("pass"));
    r.results.push(...report({ pass: 2, fail: 1, blocked: 1 }).results);
    const text = summarize(r, judge(r, LENIENT), { short: true });
    assert.equal(rows(text).length, 5);
    assert.ok(!text.includes("<details>") && text.includes("do not fit in a comment"));
  });
});

describe("directory readiness in the report", () => {
  const show = (directory, options) => {
    const r = report({ pass: 4 });
    return summarize(r, judge(r, LENIENT), { directory, ...options });
  };
  const section = (text) => text.slice(text.indexOf("### Directory readiness"), text.indexOf("<details><summary>4 other checks passed"));
  const problems = (text) => section(text).split("<details>")[0].split("\n").filter((l) => /^\| (❌|⚠️|✅|➖)/u.test(l));

  test("it is left out unless it ran", () => assert.ok(!show(undefined).includes("Directory readiness")));
  test("ready shows the counts, the warning and the folded passes", () => {
    const text = section(show(readiness({ pass: 7, warn: 1 })));
    assert.match(text, /^### Directory readiness\n\n\*\*✅ Ready\*\*: 7 passed, 0 failed, 1 warning\.\n\n\| Result \| Check \| Details \|\n/);
    assert.deepEqual(problems(text), [`| ⚠️ Warn | ready warn 0 | warn detail [Rule](${SOURCE}) |`]);
    assert.ok(text.includes("<details><summary>7 readiness checks passed</summary>\n\n| Result |"));
    assert.ok(text.includes("Anthropic makes the final call. [What it means](https://github.com/scales-baby/mcp-certify-action#check-directory-readiness)"));
    assert.ok(!text.includes("Not ready") && !text.includes("not proven"));
  });
  test("not ready lists failures first, each with its rule", () => {
    const text = show(readiness({ warn: 1, pass: 5, fail: 2 }));
    assert.ok(text.includes("\n**❌ Not ready**: 5 passed, 2 failed, 1 warning.\n"));
    assert.ok(!text.includes("✅ Ready"));
    assert.deepEqual(problems(text), [`| ❌ Fail | ready fail 0 | fail detail [Rule](${SOURCE}) |`, `| ❌ Fail | ready fail 1 | fail detail [Rule](${SOURCE}) |`, `| ⚠️ Warn | ready warn 0 | warn detail [Rule](${SOURCE}) |`]);
  });
  test("a check that could not run means not ready, and says so", () => {
    const text = show(readiness({ pass: 7, blocked: 1 }));
    assert.ok(text.includes("**❌ Not ready**: 7 passed, 0 failed, 0 warnings.\n1 check could not run, so this server is not proven ready."));
    assert.deepEqual(problems(text), [`| ➖ Not run | ready blocked 0 | blocked detail [Rule](${SOURCE}) |`]);
  });
  test("checks a server with no sign-in does not need are not problems", () => {
    const text = show(readiness({ pass: 2, na: 6 }));
    assert.ok(text.includes("**✅ Ready**: 2 passed"));
    assert.deepEqual(problems(text), []);
    assert.ok(text.includes("<summary>8 readiness checks passed or not needed</summary>"));
  });
  test("the short report keeps the answer and the counts without the tables", () => {
    const text = show(readiness({ pass: 6, fail: 2 }), { short: true });
    assert.ok(text.includes("**❌ Not ready**: 6 passed, 2 failed, 0 warnings."));
    assert.ok(!text.includes("| ready ") && !text.includes("<details>"));
  });
  test("text from the server cannot add links, HTML, mentions or table cells", () => {
    const directory = readiness({ fail: 1 });
    directory.checks[0].detail = "a | b\n| x | <img src=x> [click](https://bad.example) `code` @someone";
    const [row, ...rest] = problems(show(directory));
    assert.deepEqual(rest, []);
    assert.equal(row.split("|").length, 5);
    assert.doesNotMatch(row.replace(`[Rule](${SOURCE})`, "").replace(/&#\d+;/g, ""), /[<>[\]`@]|https:\/\//);
  });
  test("its link leads to a heading in the README", () => assert.match(readFileSync(new URL("../README.md", import.meta.url), "utf8"), /^## Check directory readiness$/m));
});

describe("checker link", () => {
  const PLAIN = "https://nest.scales.baby/mcp-checker/";
  for (const endpoint of ["https://mcp.example.com/mcp", "https://mcp.example.com", "https://mcp.example.com/a)b(c", "https://mcp.example.com/it's*!~", "https://mcp.example.com/%E2%82%AC/a%20b", "https://mcp.example.com:8443/my-long-server-name-2026/mcp"])
    test(`${endpoint} survives the round trip`, () => {
      const link = checkerLink({ endpoint });
      assert.equal(new URL(link).searchParams.get("url"), endpoint);
      assert.match(link, /^https:\/\/nest\.scales\.baby\/mcp-checker\/\?url=[\w.~%-]+$/);
    });
  for (const [why, target] of [
    ["a local address", { endpoint: "http://localhost:3000/mcp" }],
    ["a local https address", { endpoint: "https://localhost/mcp", local: true }],
    ["a query", { endpoint: "https://mcp.example.com/mcp?k=abc" }],
    ["a key in the path", { endpoint: "https://mcp.example.com/s/3f9c1b7e2a64d8a0/mcp" }],
    ["a UUID in the path", { endpoint: "https://mcp.example.com/0b9f6c1e-1111-4222-8333-0123456789ab/mcp" }],
    ["an address the checker would ignore for its length", { endpoint: `https://mcp.example.com/${"a/".repeat(1_100)}` }],
  ])
    test(`${why} is left out`, () => assert.equal(checkerLink(target), PLAIN));
});

describe("run", () => {
  test("a pass exits 0 and sets every output", async () => {
    const { code, outputs, log } = await action({ url: "https://a.example/mcp" }, fake(report({ pass: 9, warn: 1, blocked: 4 })));
    assert.equal(code, 0);
    assert.deepEqual(outputs, { score: "95", status: "pass", passed: "9", failed: "0", warnings: "1", blocked: "4", "directory-ready": "skipped" });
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
    await action({ url: "https://a.example/mcp", MCP_CERTIFIER_TOKEN: "test-value\n" }, fake(report({ pass: 1 }), seen));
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
  test("the readiness check is off by default and never called", async () => {
    const seen = [];
    const { outputs, log, summary } = await action({ url: "https://a.example/mcp" }, fakeWith(readiness({ pass: 8 }), { seen }));
    assert.deepEqual(seen, []);
    assert.equal(outputs["directory-ready"], "skipped");
    assert.ok(!log.includes("readiness text") && !summary.includes("Directory readiness"));
  });
  test("ready sets directory-ready to true", async () => {
    const { code, outputs, summary } = await action({ url: "https://a.example/mcp", "directory-check": "true" }, fakeWith(readiness({ pass: 7, warn: 1 })));
    assert.deepEqual([code, outputs["directory-ready"]], [0, "true"]);
    assert.ok(summary.includes("**✅ Ready**: 7 passed, 0 failed, 1 warning."));
  });
  for (const [why, counts] of [["a failure", { pass: 7, fail: 1 }], ["a check that could not run", { pass: 7, blocked: 1 }]])
    test(`${why} sets directory-ready to false and leaves the score and the job alone`, async () => {
      const { code, outputs, log } = await action({ url: "https://a.example/mcp", "directory-check": "true", "fail-on-warn": "true", "min-score": "100" }, fakeWith(readiness(counts)));
      assert.equal(code, 0);
      assert.deepEqual(outputs, { score: "100", status: "pass", passed: "4", failed: "0", warnings: "0", blocked: "0", "directory-ready": "false" });
      assert.ok(!log.includes("::error"));
    });
  test("ready does not rescue a failed check", async () => {
    const { code, outputs } = await action({ url: "https://a.example/mcp", "directory-check": "true" }, fakeWith(readiness({ pass: 8 }), { result: report({ pass: 9, fail: 1 }) }));
    assert.deepEqual([code, outputs.status, outputs["directory-ready"]], [1, "fail", "true"]);
  });
  test("the readiness check gets the address that answered, and never the token", async () => {
    const seen = [];
    await action({ url: "https://mcp.example.com", "directory-check": "true", MCP_CERTIFIER_TOKEN: "test-value" }, fakeWith(readiness({ pass: 8 }), { seen }));
    assert.deepEqual(seen, [["https://mcp.example.com/mcp"]]);
  });
  test("the runner reads no commands while the readiness report prints", async () => {
    const { log } = await action({ url: "https://a.example/mcp", "directory-check": "true" }, fakeWith(readiness({ pass: 8 })));
    const [, key] = log.match(/^::stop-commands::([0-9a-f-]{36})\n/m);
    assert.ok(log.includes(`report text\n\nreadiness text\n::${key}::\n`));
  });
  test("post-summary false still sets directory-ready", async () => {
    const { outputs, summary } = await action({ url: "https://a.example/mcp", "directory-check": "true", "post-summary": "false" }, fakeWith(readiness({ pass: 8 })));
    assert.deepEqual([outputs["directory-ready"], summary], ["true", ""]);
  });
  test("a readiness check that breaks is an error, never ready", async () => {
    const load = async () => ({ ...(await fakeWith()()), directoryCheck: async () => { throw new Error("it broke"); } });
    const { code, outputs, log } = await action({ url: "https://a.example/mcp", "directory-check": "true" }, load);
    assert.deepEqual([code, outputs.status, outputs["directory-ready"]], [1, "error", "skipped"]);
    assert.match(log, /::[0-9a-f-]{36}::\n::error title=MCP check::MCP check could not run: it broke$/);
  });
  test("bad inputs stop before anything is downloaded", async () => {
    const { code, outputs } = await action({ url: "" }, () => assert.fail("downloaded"));
    assert.deepEqual([code, outputs.status], [1, "error"]);
  });
});

test("a changed download is refused", () => assert.throws(() => verify(Buffer.from("something else")), /does not match its pinned SHA-256/));

// undefined is the pinned release. The report has to work with the ones before it too.
for (const release of [undefined, { version: "1.1.0", sha256: "a72f0db9febc32e38c0f2bff010c3302d04a534a1e8c65588098586aca49c243" }, { version: "1.0.0", sha256: "495f7de7dd84e76c0850708e9095c059c056adf3b3477115120dafcec91950ce" }]) describe(`with the real certifier, ${release?.version ?? "as pinned"}`, () => {
  let certifier;
  const load = async () => certifier;
  before(async () => (certifier = await loadCertifier(undefined, release)));
  const against = async (t, change, inputs = {}, oauth) => {
    const server = await startServer({ change, oauth });
    t.after(server.close);
    return action({ url: server.url, ...inputs }, load);
  };

  test("the version is the one asked for", () => release ? assert.equal(certifier.VERSION, release.version) : assert.equal(certifier.VERSION, "1.2.0"));
  test("a server with sign-in gets an OAuth discovery table", async (t) => {
    const { summary } = await against(t, undefined, {}, {});
    const section = summary.slice(summary.indexOf("### OAuth discovery"), summary.indexOf("<details>"));
    assert.deepEqual(section.match(/^\| (?:✅ Pass|➖ Not run) /gm), ["| ✅ Pass ", "| ✅ Pass ", "| ✅ Pass ", "| ✅ Pass ", "| ➖ Not run "]);
    assert.ok(section.includes("| This action never registers OAuth clients. [Rule]"));
    assert.ok(!summary.includes("--no-register"));
  });
  test("missing PKCE fails in the OAuth discovery table", async (t) => {
    const { code, summary } = await against(t, undefined, {}, { code_challenge_methods_supported: ["plain"] });
    assert.equal(code, 1);
    assert.match(summary, /\| ❌ Fail \| Metadata offers PKCE S256 \| code&#95;challenge&#95;methods&#95;supported does not list S256/);
  });
  test("a good server scores 100", async (t) => {
    const { code, outputs } = await against(t, undefined, { "fail-on-warn": "true", "min-score": "100" });
    assert.equal(code, 0);
    assert.deepEqual({ ...outputs, passed: Number(outputs.passed) > 30 }, { score: "100", status: "pass", passed: true, failed: "0", warnings: "0", blocked: "0", "directory-ready": "skipped" });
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

  // Older releases have no readiness check.
  if (release) return;
  const ready = async (t, oauth, inputs) => {
    const { summary, ...rest } = await against(t, undefined, { "directory-check": "true", ...inputs }, oauth);
    const section = summary.slice(summary.indexOf("### Directory readiness"), summary.indexOf("### OAuth discovery"));
    return { ...rest, section, failed: [...section.matchAll(/^\| ❌ Fail \| (.+?) \|/gm)].map((m) => m[1]) };
  };
  const LOCAL = "The server uses HTTPS";
  test("directory-check: only the local address keeps a good server from being ready", async (t) => {
    const { outputs, section, failed, log } = await ready(t, {});
    assert.equal(outputs["directory-ready"], "false");
    assert.deepEqual(failed, [LOCAL]);
    assert.ok(section.includes("**❌ Not ready**: 6 passed, 1 failed, 1 warning."));
    assert.match(section, /^\| ⚠️ Warn \| Metadata links to a privacy policy and documentation \|/m);
    assert.match(log, /^6 passed, 1 failed, 1 warning, 0 blocked, 0 not applicable\nNOT READY\./m);
  });
  test("directory-check: a server with no sign-in does not need the sign-in checks", async (t) => {
    const { code, outputs, section, failed } = await ready(t);
    assert.deepEqual([code, outputs.score, outputs["directory-ready"]], [0, "100", "false"]);
    assert.deepEqual(failed, [LOCAL]);
    assert.equal(section.match(/^\| ➖ Not needed \|/gm).length, 6);
  });
  test("directory-check: a bare host is judged at the address that answers", async (t) => {
    const server = await startServer({ oauth: {} });
    t.after(server.close);
    const { log } = await action({ url: new URL(server.url).origin, "directory-check": "true" }, load);
    assert.ok(log.includes(`readiness, signed out: ${server.url}\n`));
    assert.match(log, /^6 passed, 1 failed, 1 warning, 0 blocked/m);
  });
  test("directory-check: the policy warning goes away when the links are there", async (t) => {
    const { section } = await ready(t, { op_policy_uri: "https://tides.example/privacy", service_documentation: "https://tides.example/docs" });
    assert.ok(section.includes("7 passed, 1 failed, 0 warnings."));
  });
  for (const [fault, oauth, title] of [
    ["no PKCE S256", { code_challenge_methods_supported: ["plain"] }, "Metadata offers PKCE S256"],
    ["no refresh_token grant", { grant_types_supported: ["authorization_code"] }, "Metadata offers the refresh&#95;token grant"],
    ["no way to register", { registration_endpoint: undefined }, "Metadata offers a way for Claude to register"],
    ["the wrong issuer", { issuer: "https://other.example" }, "Authorization server metadata is complete"],
  ])
    test(`directory-check: a planted fault is caught: ${fault}`, async (t) => assert.deepEqual((await ready(t, oauth)).failed, [LOCAL, title]));
  test("directory-check: a server that does not answer is not ready", async () => {
    const server = await startServer();
    server.close();
    const { code, outputs, summary } = await action({ url: server.url, "directory-check": "true" }, load);
    assert.deepEqual([code, outputs["directory-ready"]], [1, "false"]);
    assert.ok(summary.includes("7 checks could not run, so this server is not proven ready."));
  });
});

test("the entry file sets the exit code of the process", () => {
  const entry = new URL("../src/index.js", import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(entry)], { env: { ...process.env, INPUT_URL: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" }, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^::error title=MCP check::MCP check could not run: url is required/);
});
