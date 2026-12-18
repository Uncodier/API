<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Plan execution

- A healthy plan has no turn quota, per step or across the whole run. Continue the same step from its acknowledged checkpoint. Never force a reporting-only turn, pause, fail, or ask the user to resume because of a turn count.
- Preserve explicit pause/cancel, indispensable user input, billing, authorization, ownership and uncertain-effect safeguards. A limit on retries of a failed operation is not a limit on successful work turns. See [Robots plan controls](docs/ROBOTS_PLAN_CONTROLS.md).

## Secret-safe tests and documentation

- Never commit real credentials, even in tests, examples, logs, or snapshots.
- In offline redaction/authentication tests, generate synthetic credential values at runtime with `node:crypto`; construct authenticated URLs with `URL` setters on reserved test hosts.
- Preserve assertions that each sensitive value is absent after redaction; do not replace security inputs with already-redacted text or drop coverage to avoid an alert.
- Never encode or split a real secret to hide it from scanning. Do not disable detectors or exclude entire test/documentation directories.
- See [secret-scanning policy and incident handling](docs/SECRET_SCANNING.md). A new commit does not remove historical GitGuardian incidents.

## Reporting a push

- When asked to push local changes, inventory each requested repository first: staged, unstaged, deleted and untracked files, plus local commits not on the target branch. If validation blocks part of the request, tell the user what is blocked and why before publishing a subset. Do not silently narrow the scope.
- After a push, verify that the published commit is on the actual remote branch (for example, check the remote tip with `git ls-remote`), then recheck the original working tree, even if the release came from a separate worktree. A successful deployment does not prove that all local changes were pushed.
- In the final response, state for each repository which branch and commit were verified and whether **all requested changes were pushed**. If the push was partial or skipped, say so explicitly, summarize what remains local and why, and give the next step. If remote verification failed, report the push as unverified, not complete.
