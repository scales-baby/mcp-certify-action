# MCP Certify

[![CI](https://github.com/scales-baby/mcp-certify-action/actions/workflows/ci.yml/badge.svg)](https://github.com/scales-baby/mcp-certify-action/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/scales-baby/mcp-certify-action)](https://github.com/scales-baby/mcp-certify-action/releases/latest)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A GitHub Action that checks your remote MCP server against the rules for [Claude's Connectors Directory](https://claude.com/docs/connectors/directory): OAuth 2.1, PKCE, Streamable HTTP, tool definitions, and your privacy and docs pages.

Save this as `.github/workflows/mcp.yml` and put in your server's address:

```yaml
on: [push, pull_request]
jobs:
  mcp:
    runs-on: ubuntu-latest
    steps:
      - { uses: scales-baby/mcp-certify-action@v1, with: { url: "https://your-mcp.example.com/mcp" } }
```

The job fails if any check fails. The job summary shows:

- your OAuth discovery results in one table, each with a link to the rule behind it
- anything else that failed or needs a look
- a badge you can copy into your README
- a link that opens your server in the [free Nest checker](https://nest.scales.baby/mcp-checker/)

To see if your server is ready to submit, [turn on `directory-check`](#check-directory-readiness).

You can also get the same report [as a comment on the pull request](#comment-on-the-pull-request).

To debug one server without CI, use the [free checker in your browser](https://nest.scales.baby/mcp-checker/). It runs a shorter set of checks, so its score can differ.

## See it in production

We built this while shipping [Nest](https://nest.scales.baby), which is live in the Claude Connectors Directory as a [Community connector](https://claude.com/docs/connectors/verification#community). Nest keeps your weekly goals, focus and promises where your AI apps can use them. This repo's [CI](https://github.com/scales-baby/mcp-certify-action/actions/workflows/ci.yml) runs the action against Nest on every push.

- **Compare OAuth readiness.** The [leaderboard](https://nest.scales.baby/mcp-leaderboard/) shows how 30 public servers did, Nest included, with a link to re-test each one live.
- **Move a task between apps.** [nest-cli v1.2.1](https://github.com/scales-baby/nest-cli) has [`nest handoff`](https://github.com/scales-baby/nest-cli#hand-a-task-to-another-app), which writes the prompts to carry a task between Claude, Cursor, Codex and ChatGPT.
- **Start a new server.** [remote-mcp-oauth-starter](https://github.com/scales-baby/remote-mcp-oauth-starter) is a template with OAuth done and this action already set up.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `url` | required | Your remote MCP server |
| `fail-on-warn` | `false` | Also fails the job on warnings |
| `min-score` | `80` | Fails the job when the score is below this number, from 0 to 100 |
| `directory-check` | `false` | Also checks if your server is [ready for the Connectors Directory](#check-directory-readiness) |
| `post-summary` | `true` | Writes the results and a README badge to the job summary |
| `comment-on-pr` | `false` | Keeps one comment with the results on the pull request |
| `github-token` | the job's own token | Used only for that comment |

## Outputs

| Output | Meaning |
| --- | --- |
| `score` | 0 to 100, over the checks that ran. A pass counts in full and a warning counts as half |
| `status` | `pass`, `fail`, or `error` when the check could not run |
| `passed` | Checks that passed |
| `failed` | Checks that failed |
| `warnings` | Checks with a warning |
| `blocked` | Checks that could not run, for example because they need sign-in |
| `directory-ready` | `true` or `false` with `directory-check` on. `skipped` when it is off or the check could not run |

A failed check always fails the job, even when the score is above `min-score`. To see results without failing the job, add `continue-on-error: true` to the step.

## Check directory readiness

Set `directory-check: true` to find out if your server is ready to submit to the [Anthropic Connectors Directory](https://claude.com/docs/connectors/directory):

```yaml
      - uses: scales-baby/mcp-certify-action@v1
        id: mcp
        with:
          url: https://your-mcp.example.com/mcp
          directory-check: true
```

The job summary, and the pull request comment if you use it, get a **Directory readiness** section. It says Ready or Not ready, counts what passed, failed or needs a look, and links each problem to the rule behind it.

It runs eight signed-out checks:

- HTTPS on a public address
- a 401 that points to your sign-in metadata
- protected resource metadata that names your exact address
- complete authorization server metadata
- PKCE `S256`
- the `refresh_token` grant
- a way for Claude to register
- links to a privacy policy and documentation, which only give a warning when they are missing

A server with no sign-in can be ready too. A server on `localhost` never is, because the directory needs a public address. If a check could not run, the server counts as not ready.

This section never changes the score or fails the job, even with `fail-on-warn` on. To stop the job when the server is not ready, add a step after it:

```yaml
      - if: steps.mcp.outputs.directory-ready != 'true'
        run: exit 1
```

It is stricter than the main check in places. For example, a missing `refresh_token` grant is a failure here and a warning there. [See what each check means](https://github.com/scales-baby/mcp-connector-certifier#check-directory-readiness).

Ready means ready for the full check, which also covers your tools and sign-in. Anthropic makes the final call.

Passing is not required for a directory listing. We ran the same check on 30 public servers on 24 December 2026, and 21 came back ready. Asana, Box, ClickUp and Slack came back not ready, and the directory already listed them. The results are in [mcp-oauth-benchmark](https://github.com/scales-baby/mcp-oauth-benchmark) v1.1.0.

## Comment on the pull request

This is off by default because it needs permission to write. To turn it on, give the job `pull-requests: write` and set `comment-on-pr`:

```yaml
on: [push, pull_request]
jobs:
  mcp:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: scales-baby/mcp-certify-action@v1
        with:
          url: https://your-mcp.example.com/mcp
          comment-on-pr: true
```

The first run adds a comment and later runs update it, so a pull request never fills up with old results. If you use the action in more than one step, each step keeps its own comment. Jobs in a matrix share one, and so do two calls to the same reusable workflow or composite action. Turn it on for only one of those.

GitHub gives pull requests from forks a read-only token. Those runs show a warning instead of a comment, and the result of the check stays the same.

### What it keeps private

The summary, the comment and what the action logs leave out your tokens, and any part of the address that could be a key: the query and long random parts of the path. The checker link then opens without an address. This cannot catch every kind of secret, so leave the comment off if your server's address is private.

GitHub itself prints the inputs of every step in the log. If your address holds a key, store the whole address as a secret and use `url: ${{ secrets.MCP_URL }}`, so GitHub masks it.

## Check the code in a pull request

The action checks whatever is live at `url`. To test the code in a pull request, start your server in the job:

```yaml
on: pull_request
jobs:
  mcp:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: npm ci
      - run: npm start &
      - run: curl --silent --output /dev/null --retry 20 --retry-delay 1 --retry-connrefused http://localhost:3000/mcp
      - uses: scales-baby/mcp-certify-action@v1
        with:
          url: http://localhost:3000/mcp
```

Plain `http` works only for `localhost`.

If your host reports deployments to GitHub, you can check each one as it goes live:

```yaml
on: deployment_status
jobs:
  mcp:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: scales-baby/mcp-certify-action@v1
        with:
          url: ${{ github.event.deployment_status.environment_url }}/mcp
```

## Check your tools too

If your server needs sign-in, the action only sees it from the outside. Those runs check discovery, OAuth metadata and your public pages, and list the rest as "could not run". A score of 100 there does not cover your tools.

To check them, add an access token for a **test account**:

```yaml
      - uses: scales-baby/mcp-certify-action@v1
        with:
          url: https://your-mcp.example.com/mcp
        env:
          MCP_CERTIFIER_TOKEN: ${{ secrets.MCP_TEST_TOKEN }}
```

The token has to be valid when the job runs. An expired one fails the job.

A few checks need a browser, such as whether a wrong PKCE verifier is refused. Before you submit, run the [command line version](https://github.com/scales-baby/mcp-connector-certifier#run-the-full-check) with `--login`.

## Add the badge

Each job summary with a score above 0 has a badge, ready to copy:

```markdown
[![Nest MCP Checker: 100/100](https://nest.scales.baby/api/mcp-badge?score=100)](https://nest.scales.baby/mcp-checker/?url=https%3A%2F%2Fyour-mcp.example.com%2Fmcp)
```

It keeps that score until you change it. The next one follows your latest run on your default branch instead, so your workflow has to run on `push` too. Replace `OWNER/REPO`, and `main` if your default branch has another name:

```markdown
[![MCP Checked via nest.scales.baby/mcp-checker](https://img.shields.io/github/actions/workflow/status/OWNER/REPO/mcp.yml?branch=main&label=MCP%20Checked%20via%20nest.scales.baby%2Fmcp-checker)](https://nest.scales.baby/mcp-checker/)
```

[![MCP Checked via nest.scales.baby/mcp-checker](https://img.shields.io/github/actions/workflow/status/scales-baby/mcp-certify-action/ci.yml?branch=main&label=MCP%20Checked%20via%20nest.scales.baby%2Fmcp-checker)](https://nest.scales.baby/mcp-checker/)

## What it does to your server

- It sends signed-out requests, broken requests and made-up tokens.
- It calls tools marked `readOnlyHint: true` when they are open to everyone or you give it a token. It never calls a tool that is not marked read-only.
- With `directory-check` on, it also sends one or two signed-out requests and reads your public metadata. That part never uses your token or calls a tool.
- It never registers OAuth clients, so CI runs do not fill up your server. The checks that need that show as "could not run".

Only run it against servers you are allowed to test.

## How it works

The action has no dependencies and no build step. It downloads [mcp-connector-certifier](https://github.com/scales-baby/mcp-connector-certifier) v1.2.0 from its GitHub release, stops if the file does not match a pinned SHA-256, then runs it. There is no telemetry.

The badge image loads from `nest.scales.baby` and sends only the score. The checker link holds your server's address, which reaches Nest when someone opens it.

`@v1` moves with each 1.x release, and is now v1.2.0. For a version that never changes, pin a full commit SHA.

A pass is not approval. Anthropic makes the final call.

## Contribute

You need Node 24.

```sh
npm test
npm run test:live
```

## License

[MIT](LICENSE). This is an independent project, not made or endorsed by Anthropic.
