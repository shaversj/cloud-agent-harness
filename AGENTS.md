# Cloud Agent Harness

## Project Overview

The harness takes a repository and an instruction, edits an isolated checkout and opens a tested pull request for human review. One Node.js 24 service runs the Hono API, scheduler, Pi Durable agent loop and Git publisher. PostgreSQL 19 stores tasks and conversations. OpenSandbox provides each remote checkout.

## Getting Started

**If the web service is already configured**, run `make up` from the repository root. When it finishes, open the configured HTTPS address and sign in. The default is `https://localhost` on the Docker host. For the shared board, open **Factory** or run `HARNESS_URL=https://YOUR_HOST npm run tui` from a checkout with dependencies installed.

### Set up the web service for the first time

1. On the Linux Docker host, open the repository root. With Node.js 24 installed, run `npm ci`.
2. Run `make workspace-image` to build the image used for task checkouts. The last line prints `WORKSPACE_IMAGE=sha256:…`.
3. If `.env` is missing, copy `.env.example` to `.env`. Replace the `WORKSPACE_IMAGE` line in `.env` with the line from step 2.
4. Set the service passwords and MiniMax API key, configure repository access, and connect the GitHub App. [Docker host setup instructions](README.md#run-on-one-docker-host)
5. Run `make up`. Open the web UI, sign in, choose a repository, and submit your first task.

### Run one task from the command line

Use the local CLI to try the agent on a trusted repository. From the harness root, run `npm ci` with Node.js 24, then follow the README to configure a separate development database, data directory and model credentials. [Local runner setup](README.md#try-the-trusted-local-runner)

```sh
npm run local -- run /absolute/path/to/trusted-repository "Add a test for an empty input"
```

## Repo Layout

| Path | What lives here |
|---|---|
| `src/main.ts`, `src/local.ts` | Cloud service and trusted local CLI entry points |
| `src/http/`, `src/web/`, `src/tui.ts` | Factory and task APIs, authentication, browser UI and Pi terminal client |
| `src/runtime/`, `src/workspaces/` | Pi sessions, repository instructions, checkout access and checkpoint recovery |
| `src/tasks/`, `src/github/` | Scheduling, verification, Git publication and PR feedback |
| `src/store/` | Task catalog, Pi storage adapter and SQL migrations |
| `compose.yaml`, `config/`, `images/workspace/` | Service deployment, configuration examples and sandbox image |
| `test/` | Tests grouped by component, with cross-service tests in `test/integration/` |
| `docs/`, `docs/plans/` | Current system guides and archived planning documents, respectively |

## Testing

Run `npm run typecheck` after changing TypeScript. The browser tests build the assistant-ui panel automatically. Use `npm run build:web` to refresh it for a local Node server.

- **Run the default suite** with `npm test`. If `MINIMAX_API_KEY` is set, this includes a live MiniMax call.
- **Test one area** with the matching command below.

For any test that uses the database, point `DATABASE_URL` at a **disposable PostgreSQL 19 database**.

| If you changed | Run |
|---|---|
| Pi storage or its migrations | `npm run test:storage` |
| Task catalog, task API or scheduler | `npm run test:control` |
| Task recovery after an interruption | `npm run test:recovery` |
| Sandbox connections or snapshots (requires Docker) | `npm run test:opensandbox` |
| GitHub publishing, webhooks or PR feedback | `npm run test:github` |
| Browser UI (requires Chrome or Chromium) | `npm run test:web` |
| Pi terminal client | `npm run test:tui` |

For Compose recovery and live provider tests, see the [installation checks](README.md#verify-the-installation).

## When changing the harness

- Read repository instructions and skills from the task checkout through `ExecutionEnv`.
- Acknowledge workspace changes only after verifying a recoverable checkpoint. If an interrupted command may have affected an external system, pause for operator review.
- Keep GitHub App credentials in the control plane. Publish only the verified commit and leave merging to a human.

## Topic Docs

When a change makes a current guide inaccurate or incomplete, update that guide in the same change. Keep `docs/plans/` as a historical record of the original design and decisions.

- [README](README.md) — Start here to run the service, submit a task or set up live checks.
- [Architecture](docs/architecture.md) — Read before changing service boundaries, Pi integration, checkpoint ownership or the Git publisher.
- [Database](docs/database.md) — Trace a task through PostgreSQL before changing migrations, Pi storage or checkpoint selection.
- [Task API](docs/api.md) — Use for client requests, retry behavior, SSE snapshots and recovery actions.
- [Operations guide](docs/operations.md) — Diagnose a stalled task, back up the deployment or restore it on a replacement host.
- [Implementation plan](docs/plans/2026-11-28-1025-feat-durable-cloud-agent-plan.md) — Consult for the original requirements, milestone decisions and acceptance criteria.
