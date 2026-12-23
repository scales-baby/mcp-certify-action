// Runs the action against a stand-in for the GitHub API that keeps comments the way GitHub does.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { run } from "../src/action.js";
import { marker } from "../src/comment.js";
import { hider, privateParts } from "../src/private.js";

const GITHUB_TOKEN = "ghs_madeUpJobToken0123456789";
const MCP_TOKEN = "made/up+access=token-0123456789";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const PULL_REQUEST = { pull_request: { number: 7, head: { sha: SHA } } };

const dir = mkdtempSync(join(tmpdir(), "mcp-certify-comment-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

// `refuse` answers a request in place of GitHub, for one kind of request or all of them.
async function startGitHub(t, { comments = [], refuse = () => null, pageSize = 100 } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { query, variables } = JSON.parse(text);
    const kind = ["addComment", "updateIssueComment"].find((k) => query.includes(k)) ?? "find";
    calls.push({ kind, variables, authorization: req.headers.authorization });
    const answer = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
    const refusal = refuse(kind);
    if (refusal) return answer(...refusal);
    if (kind !== "find") assert.match(query, kind === "addComment" ? /addComment\(input: \{ subjectId: \$id, body: \$body \}\)/ : /updateIssueComment\(input: \{ id: \$id, body: \$body \}\)/);
    if (kind === "addComment") comments.push({ id: `C${comments.length + 1}`, viewerDidAuthor: true, body: variables.body });
    if (kind === "updateIssueComment") comments.find((c) => c.id === variables.id).body = variables.body;
    if (kind !== "find") return answer(200, { data: { [kind]: { clientMutationId: null } } });
    // Like GitHub, answer only what the query asks for.
    const from = query.includes("after: $after") ? Number(variables.after ?? 0) : 0;
    const asked = query.match(/nodes \{ ([^}]+) \}/)[1].split(" ");
    const nodes = comments.slice(from, from + pageSize).map((c) => Object.fromEntries(asked.map((name) => [name, c[name]])));
    const pageInfo = { hasNextPage: from + pageSize < comments.length, endCursor: String(from + pageSize) };
    answer(200, { data: { repository: { pullRequest: { id: "PR7", comments: { nodes, pageInfo } } } } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, comments, calls };
}

const report = (counts, more = {}) => ({
  endpoint: "https://mcp.example.com/mcp",
  results: Object.entries(counts).flatMap(([status, n]) => Array.from({ length: n }, (_, i) => ({ id: `${status}.${i}`, title: `${status} ${i}`, status, detail: `${status} detail`, source: "https://example.com/rule" }))),
  ...more,
});

async function action(github, { result = report({ pass: 4 }), event = PULL_REQUEST, inputs = {}, env = {}, certify = async () => result, directory } = {}) {
  const file = (name, text = "") => {
    const path = join(dir, `${name}-${++files}`);
    writeFileSync(path, text);
    return path;
  };
  const summary = file("summary");
  const output = file("output");
  const log = [];
  const all = {
    GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, GITHUB_EVENT_PATH: file("event", JSON.stringify(event)), GITHUB_GRAPHQL_URL: github.url,
    GITHUB_REPOSITORY: "acme/tides", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "42", GITHUB_WORKFLOW: "CI", GITHUB_JOB: "mcp", GITHUB_ACTION: "check",
    MCP_CERTIFIER_TOKEN: MCP_TOKEN, INPUT_URL: "https://mcp.example.com/mcp", "INPUT_COMMENT-ON-PR": "true", "INPUT_GITHUB-TOKEN": GITHUB_TOKEN,
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])), ...env,
  };
  const code = await run(all, { load: async () => ({
    certify, format: (r) => r.results.map((x) => x.detail).join("\n"),
    directoryCheck: async (endpoint) => ({ endpoint, directoryCheck: directory }), formatDirectory: (r) => [r.endpoint, ...r.directoryCheck.checks.map((x) => x.detail)].join("\n"),
  }), print: (line) => log.push(line) });
  return { code, log: log.join("\n"), summary: readFileSync(summary, "utf8"), outputs: readFileSync(output, "utf8") };
}

describe("pull request comment", () => {
  test("it is off by default, and GitHub is never called", async (t) => {
    const github = await startGitHub(t);
    await action(github, { inputs: { "comment-on-pr": "" } });
    assert.deepEqual(github.calls, []);
  });
  test("the first run creates a comment with the report", async (t) => {
    const github = await startGitHub(t, { comments: [{ id: "C1", viewerDidAuthor: false, body: "Looks good" }] });
    const { code, log, summary } = await action(github);
    assert.equal(code, 0);
    assert.match(log, /^Pull request comment created\.$/m);
    assert.deepEqual(github.calls.map((c) => c.kind), ["find", "addComment"]);
    assert.deepEqual(github.calls[0].variables, { owner: "acme", name: "tides", number: 7, after: null });
    assert.equal(github.calls[1].variables.id, "PR7");
    assert.equal(github.calls[1].authorization, `Bearer ${GITHUB_TOKEN}`);
    const { body } = github.comments[1];
    assert.match(body, /^<!-- mcp-certify-action:[0-9a-f]{16} -->\n## ✅ MCP check passed: 100\/100\n/);
    assert.ok(body.includes(summary));
    assert.ok(body.includes("[this run](https://github.com/acme/tides/actions/runs/42) for 0123456."));
  });
  const readiness = (status, detail = "why") => ({ ready: status === "pass", passed: status === "pass" ? 8 : 7, failed: status === "fail" ? 1 : 0, warnings: 0, blocked: 0, notApplicable: 0, checks: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, title: `check ${i}`, status: i ? "pass" : status, detail, source: "https://example.com/rule" })) });
  test("directory-check adds the readiness section, and later runs update it", async (t) => {
    const github = await startGitHub(t);
    const inputs = { "directory-check": "true" };
    await action(github, { inputs, directory: readiness("fail") });
    assert.match(github.comments[0].body, /### Directory readiness\n\n\*\*❌ Not ready\*\*: 7 passed, 1 failed, 0 warnings\.\n\n\| Result .+\n.+\n\| ❌ Fail \| check 0 \| why \[Rule\]/);
    await action(github, { inputs, directory: readiness("pass") });
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /\*\*✅ Ready\*\*: 8 passed, 0 failed, 0 warnings\./);
    assert.ok(!github.comments[0].body.includes("Not ready"));
    await action(github, { directory: readiness("pass") });
    assert.ok(!github.comments[0].body.includes("Directory readiness"));
  });
  test("a report too long for GitHub still says if the server is ready", async (t) => {
    const github = await startGitHub(t);
    const result = report({ fail: 60 });
    for (const r of result.results) r.detail = "<".repeat(800);
    await action(github, { result, inputs: { "directory-check": "true" }, directory: readiness("fail", "<".repeat(800)) });
    const { body } = github.comments[0];
    assert.ok(body.length < 65_536);
    assert.match(body, /\*\*❌ Not ready\*\*: 7 passed, 1 failed, 0 warnings\./);
    assert.match(body, /do not fit in a comment/);
  });
  test("later runs update that comment and add no more", async (t) => {
    const github = await startGitHub(t);
    await action(github);
    const { code, log } = await action(github, { result: report({ fail: 1, pass: 1 }), inputs: { url: "https://preview-2.example.com/mcp" } });
    assert.equal(code, 1);
    assert.match(log, /^Pull request comment updated\.$/m);
    await action(github, { result: report({ warn: 1, pass: 1 }) });
    assert.deepEqual(github.calls.map((c) => c.kind), ["find", "addComment", "find", "updateIssueComment", "find", "updateIssueComment"]);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /MCP check failed: 75\/100/);
  });
  test("it finds its comment past the first page", async (t) => {
    const other = (_, i) => ({ id: `O${i}`, viewerDidAuthor: false, body: "hi" });
    const comments = [...Array.from({ length: 5 }, other), { id: "ours", viewerDidAuthor: true, body: marker({ GITHUB_WORKFLOW: "CI", GITHUB_JOB: "mcp", GITHUB_ACTION: "check" }) }];
    const github = await startGitHub(t, { pageSize: 2, comments });
    await action(github);
    assert.deepEqual(github.calls.map((c) => [c.kind, c.variables.after ?? c.variables.id]), [["find", undefined], ["find", "2"], ["find", "4"], ["updateIssueComment", "ours"]].map(([k, v]) => [k, v]));
  });
  test("it never edits a comment by someone else, or one that only quotes the marker", async (t) => {
    const mark = marker({ GITHUB_WORKFLOW: "CI", GITHUB_JOB: "mcp", GITHUB_ACTION: "check" });
    const github = await startGitHub(t, { comments: [{ id: "A", viewerDidAuthor: false, body: `${mark}\nmine now` }, { id: "B", viewerDidAuthor: true, body: `> ${mark}` }] });
    await action(github);
    assert.deepEqual(github.comments.map((c) => c.body.split("\n")[0]), [mark, `> ${mark}`, mark]);
    assert.equal(github.comments[0].body, `${mark}\nmine now`);
  });
  test("two steps keep a comment each", async (t) => {
    const github = await startGitHub(t);
    for (const GITHUB_ACTION of ["one", "two", "one", "two"]) await action(github, { env: { GITHUB_ACTION } });
    assert.equal(github.comments.length, 2);
  });
  test("so do two jobs, and two workflows", async (t) => {
    const github = await startGitHub(t);
    for (const env of [{}, { GITHUB_JOB: "other" }, { GITHUB_WORKFLOW: "Other" }]) await action(github, { env });
    assert.equal(github.comments.length, 3);
  });
  test("a wrong input replaces an old pass", async (t) => {
    const github = await startGitHub(t);
    await action(github);
    assert.equal((await action(github, { inputs: { url: "" } })).code, 1);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /MCP check could not run\n\nurl is required/);
  });
  test("an empty github-token gives a clear warning", async (t) => {
    const github = await startGitHub(t);
    const { code, log } = await action(github, { inputs: { "github-token": "" } });
    assert.equal(code, 0);
    assert.match(log, /^::warning .*github-token is empty/m);
    assert.deepEqual(github.calls, []);
  });
  for (const [length, short] of [[50_000, false], [70_000, true]])
    test(`a report of about ${length} characters is ${short ? "shortened" : "kept whole"}`, async (t) => {
      const github = await startGitHub(t);
      const result = report({ fail: Math.round(length / 850) });
      for (const r of result.results) r.detail = "x".repeat(800);
      const { summary } = await action(github, { result });
      assert.ok(Math.abs(summary.length - length) < 3_000, String(summary.length));
      assert.equal(github.comments[0].body.includes("do not fit in a comment"), short);
    });
  test("a check that could not run replaces an old pass", async (t) => {
    const github = await startGitHub(t);
    await action(github);
    const { code } = await action(github, { certify: async () => { throw new Error("it broke"); } });
    assert.equal(code, 1);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /MCP check could not run\n\nit broke/);
  });
  test("post-summary false still comments", async (t) => {
    const github = await startGitHub(t);
    assert.equal((await action(github, { inputs: { "post-summary": "false" } })).summary, "");
    assert.equal(github.comments.length, 1);
  });
  test("a comment on a pull request counts, and a push or an issue does not", async (t) => {
    const github = await startGitHub(t);
    for (const event of [{ ref: "refs/heads/main" }, { issue: { number: 3 } }]) {
      const { code, log } = await action(github, { event });
      assert.equal(code, 0);
      assert.match(log, /^This run is not for a pull request, so there is no comment\.$/m);
    }
    assert.deepEqual(github.calls, []);
    await action(github, { event: { issue: { number: 7, pull_request: {} } } });
    assert.equal(github.comments.length, 1);
  });
  test("a report too long for GitHub is shortened, with its markup whole", async (t) => {
    const github = await startGitHub(t);
    const result = report({ fail: 60 });
    for (const r of result.results) r.detail = "<".repeat(800);
    result.results.push({ ...result.results[0], id: "oauth.challenge" }, ...report({ pass: 60 }).results);
    const { summary } = await action(github, { result });
    assert.ok(summary.length > 65_536);
    const { body } = github.comments[0];
    assert.ok(body.length < 65_536);
    assert.match(body, /do not fit in a comment/);
    assert.match(body, /for 0123456\. The next run updates this comment\.<\/sub>\n$/);
  });

  const forbidden = { data: { addComment: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] };
  for (const [name, refuse, why] of [
    ["a read-only token", (kind) => kind === "addComment" && [200, forbidden], /Resource not accessible by integration/],
    ["a bad token", () => [401, { message: "Bad credentials" }], /Bad credentials/],
    ["an outage", () => [502, "<html>"], /HTTP 502/],
    ["a pull request it cannot see", () => [200, { data: { repository: null } }], /pull request 7 was not found/],
  ])
    test(`${name} gives a warning and leaves the result alone`, async (t) => {
      const { code, log, summary, outputs } = await action(await startGitHub(t, { refuse }));
      assert.equal(code, 0);
      assert.match(log, /^::warning title=MCP check::Could not comment on the pull request: .+ The job needs "pull-requests: write"/m);
      assert.match(log, why);
      assert.match(outputs, /^status=pass$/m);
      assert.match(summary, /MCP check passed/);
    });
  test("GitHub being down gives a warning too", async () => {
    const { code, log } = await action({ url: "http://127.0.0.1:9/graphql" });
    assert.equal(code, 0);
    assert.match(log, /^::warning /m);
  });
});

describe("secrets", () => {
  const KEY = "3f9c1b7e2a64d8a0";
  const address = `https://mcp.example.com/s/${KEY}/mcp?api_key=made%2Fup-query-value`;
  const secrets = [GITHUB_TOKEN, MCP_TOKEN, encodeURIComponent(MCP_TOKEN), KEY, "made/up-query-value", "made%2Fup-query-value"];
  // Reads the text the way a person sees it, so an escaped secret still counts.
  const clean = (escaped) => {
    const text = escaped.replaceAll("&#8288;", "").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
    for (const secret of secrets) for (const part of [secret.slice(0, 12), secret.slice(-8)]) assert.ok(!text.includes(part), `${secret} leaked`);
  };
  const quoting = (text) => report({ pass: 1, warn: 1, fail: 1, blocked: 1 }, { endpoint: address, results: [...["pass", "warn", "fail", "blocked"].map((status) => ({ id: `x.${status}`, title: `title ${text}`, status, detail: `detail ${text}`, source: "https://example.com/rule" })), { id: "oauth.challenge", title: "OAuth", status: "fail", detail: text, source: "https://example.com/rule" }] });

  test("the log, the summary, the comment and the outputs show none, even when the server repeats them", async (t) => {
    const github = await startGitHub(t);
    // The last one is cut short, the way the certifier clips long text.
    const everything = [...secrets, address, `${MCP_TOKEN.slice(0, 20)}...`].join(" ");
    const { log, summary, outputs } = await action(github, { result: quoting(everything), inputs: { url: address } });
    for (const text of [log, summary, outputs, github.comments[0].body]) clean(text);
    assert.ok(summary.includes("Server: https&#58;//mcp.example.com/s/&#42;&#42;&#42;/mcp?&#42;&#42;&#42;"));
    assert.ok(summary.includes("(https://nest.scales.baby/mcp-checker/)"));
  });
  test("the readiness section and its log show none, in every kind of result", async (t) => {
    const github = await startGitHub(t);
    const everything = [...secrets, address, `${MCP_TOKEN.slice(0, 20)}...`, "https://other.example/r/9A8b7C6d5E4f3G2h1J0k?session=redirsecret99"].join(" ");
    const statuses = ["pass", "warn", "fail", "blocked", "na"];
    const directory = { ready: false, passed: 1, failed: 1, warnings: 1, blocked: 1, notApplicable: 1, checks: statuses.map((status) => ({ id: status, title: `title ${everything}`, status, detail: `detail ${everything}`, source: "https://example.com/rule" })) };
    const { log, summary, outputs } = await action(github, { result: report({ pass: 1 }, { endpoint: address }), inputs: { url: address, "directory-check": "true" }, directory });
    const { body } = github.comments[0];
    for (const text of [log, summary, outputs, body]) {
      clean(text);
      assert.doesNotMatch(text, /9A8b7C6d|J0k|redirsecret/);
    }
    // All five rows are there, so this did not pass by leaving them out.
    for (const text of [summary, body]) assert.equal(text.match(/\| title &#42;/g).length, 5);
    assert.match(log, /^detail \*\*\*/m);
    assert.match(outputs, /^directory-ready=false$/m);
  });
  test("a readiness check that breaks shows none", async (t) => {
    const github = await startGitHub(t);
    const directory = { get ready() { return true; }, get checks() { throw new Error(`no answer from ${address} with ${MCP_TOKEN}`); } };
    const { code, log, summary } = await action(github, { inputs: { url: address, "directory-check": "true" }, directory });
    assert.equal(code, 1);
    for (const text of [log, summary, github.comments[0].body]) {
      clean(text);
      assert.match(text, /could not run/);
    }
  });
  test("the address a redirect leads to is hidden too", async (t) => {
    const github = await startGitHub(t);
    const endpoint = "https://mcp.example.com/r/9A8b7C6d5E4f3G2h1J0k/mcp?session=redirsecret99";
    const { log, summary } = await action(github, { result: report({ warn: 1 }, { endpoint, results: [{ id: "x", title: "Redirect", status: "warn", detail: `leads to ${endpoint} and /r/9A8b7C6d5E4f3G2h1J0k/mcp`, source: "https://example.com/rule" }] }) });
    for (const text of [log, summary, github.comments[0].body]) assert.doesNotMatch(text, /9A8b7C6d|J0k|redirsecret/);
  });
  test("errors show none", async (t) => {
    const github = await startGitHub(t, { refuse: () => [500, { message: `bad ${GITHUB_TOKEN}` }] });
    const { log, summary } = await action(github, { inputs: { url: address }, certify: async () => { throw new Error(`no answer from ${address} with ${MCP_TOKEN}`); } });
    clean(log);
    clean(summary);
    assert.match(log, /::warning .*bad \*\*\*/);
  });
  test("lines the certifier logs as it goes show none", async (t) => {
    const { log } = await action(await startGitHub(t), { certify: async ({ log }) => (log(`trying ${MCP_TOKEN}`), report({ pass: 1 })) });
    assert.match(log, /^trying \*\*\*$/m);
  });
  test("ordinary addresses are not hidden", () => {
    for (const plain of ["https://mcp.example.com/mcp", "https://mcp.example.com/my-long-server-name-2026/mcp", "https://mcp.example.com/v1/organizations", "https://mcp.example.com/api/v2-beta/mcp", "nope", undefined]) assert.deepEqual(privateParts(plain), []);
  });
  for (const [address, ...parts] of [
    ["https://mcp.example.com/s/3f9c1b7e2a64d8/mcp", "3f9c1b7e2a64d8"],
    ["https://mcp.example.com/bot123456789:AAHsecretSECRETsecret/mcp", "AAHsecretSECRETsecret"],
    ["https://mcp.example.com/s/kJhGfDsAqWeR-tYu1oP_/mcp", "kJhGfDsAqWeR-tYu1oP_"],
    ["https://mcp.example.com/s/kJhGfDs-AqWeR-tYu1oP/mcp", "kJhGfDs-AqWeR-tYu1oP"],
    ["https://mcp.example.com/s/sk-ab12-cd34-ef56-gh78/mcp", "sk-ab12-cd34-ef56-gh78"],
    ["https://mcp.example.com/s/%61bcdef%31ghijk/mcp", "%61bcdef%31ghijk", "abcdef1ghijk"],
    ["https://mcp.example.com/s/AbCdEfGh1234+SECRETrest/mcp", "SECRETrest"],
    ["https://mcp.example.com/mcp?access_token=AbCdEfGh1234%2BSECRETREST", "SECRETREST", "AbCdEfGh1234+SECRETREST"],
    ["https://mcp.example.com/mcp?access_token=ab12Z", "ab12Z"],
    ["https://mcp.example.com/mcp?a=1&k=abc123", "abc123"],
    ["https://someone:hunter2pass@mcp.example.com/mcp", "someone", "hunter2pass"],
    ["https://mcp.example.com/mcp#frag-secret", "frag-secret"],
  ])
    test(`${address} keeps its key hidden`, () => {
      const shown = hider(privateParts(address))(address);
      for (const part of parts) assert.ok(!shown.includes(part), shown);
      assert.match(shown, /^https:\/\/.*mcp\.example\.com\//);
    });
  test("a key is hidden outside the address too", () => {
    for (const [address, key] of [["https://a.example/mcp?a=1&k=abc123", "abc123"], ["https://a.example/%61bcdef%31ghijk/mcp", "abcdef1ghijk"], ["https://a.example/mcp?k=ab%2Bcd%2Bef", "ab+cd+ef"], ["https://a.example/mcp#frag-secret", "frag-secret"], ["https://me:hunter2pass@a.example/mcp", "hunter2pass"]]) assert.equal(hider(privateParts(address))(`got ${key} here`), "got *** here");
  });
  test("a secret is hidden in full, whatever it shares or however it is encoded", () => {
    const token = "AbCdEfGh1234+SECRETREST/xyz==";
    const hide = hider([token, "sk_live_AAAAAAAAAAA1", "sk_live_BBBBBB2", "short"]);
    for (const text of [token, encodeURIComponent(token), encodeURIComponent(token).toLowerCase(), encodeURI(token), "sk_live_BBBBBB2", "sk_live_AAAAAAAAAAA1", "sk_live_AAAA...", "short"]) assert.equal(hide(`got ${text} here`), "got *** here");
    assert.equal(hider(["a/b+c/d+e/f"])("x a%2Fb%2Bc%2Fd%2Be%2Ff x"), "x *** x");
  });
  test("an address inside the query does not hide every other address", () => {
    const hide = hider(privateParts("https://mcp.example.com/mcp?target=https://b.example/private"));
    assert.equal(hide("https://claude.ai and https://www.jsonrpc.org/specification#error_object"), "https://claude.ai and https://www.jsonrpc.org/specification#error_object");
    assert.equal(hide("to https://b.example/private"), "to ***");
  });
  test("text without secrets is unchanged, and empty secrets hide nothing", () => {
    assert.equal(hider([undefined, "", "ab"])("abc ab"), "abc ab");
    assert.equal(hider(["secret-one"])("nothing here"), "nothing here");
    assert.equal(hider(["secret-one", "secret-one-longer"])("secret-one-longer secret-one secret-o"), "*** *** ***");
  });
});
