# Changelog

## 1.2.0 (2026-12-24)

- New `directory-check` input. Set `directory-check: true` to see if your server is ready for the Anthropic Connectors Directory. It is off by default.
- The job summary and the pull request comment then get a **Directory readiness** section with Ready or Not ready, the counts, and a link to the rule behind each problem.
- New `directory-ready` output: `true`, `false` or `skipped`. The readiness check never changes the score or fails the job, so use this output if you want it to.
- It now runs [mcp-connector-certifier v1.2.0](https://github.com/scales-baby/mcp-connector-certifier/releases/tag/v1.2.0).

## 1.1.0 (2026-12-23)

- The job summary opens with an OAuth discovery table, and has a README badge and a link to the free Nest checker.
- New `comment-on-pr` input. It keeps the report in one comment on the pull request.
- The report leaves out tokens and the parts of the server's address that look like a key.

## 1.0.0 (2026-12-23)

- First release.
