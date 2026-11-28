# Cloud agent harness architecture

One Node.js service owns a coding task from submission through pull request review. Pi Durable runs the conversation inside that service. Each remote task gets a private OpenSandbox checkout. PostgreSQL holds the conversation and a reference to the last verified checkout, so a developer can close the browser and return to the same task.

```mermaid
flowchart TB
    Developer["Developer"] -->|Browser or REST client| Edge["Caddy · HTTPS"]
    GitHub["GitHub"] -->|Signed webhooks| Edge
    Edge --> App["Node.js control plane service<br/>Hono · scheduler · Pi libraries · Git publisher"]
    App -->|Git and App API| GitHub
    App -->|Task state and Pi journal| DB[("PostgreSQL 19")]
    App -->|Pi AI| Model["Model provider<br/>MiniMax M3 by default"]
    App -->|Lifecycle API| Lifecycle["OpenSandbox service"]
    Lifecycle -->|Create, snapshot, restore| Workspace["Task sandbox<br/>/workspace and .git"]
    App -->|Pi Env tools over execd| Workspace
```

## What runs where

Docker Compose runs four long-lived services on one host. Caddy terminates TLS. The Node.js 24 service serves the UI, REST API, event streams and GitHub webhook through Hono. PostgreSQL 19 stores tasks, inputs, operation records and Pi’s conversation journal. The OpenSandbox lifecycle service owns the Docker socket and creates task sandboxes on demand. Model credentials and the GitHub App signing key stay in the Node.js service. [Compose configuration](../compose.yaml) · [Service entry point](../src/main.ts)

**The harness reads `AGENTS.md`.** When a session opens, the harness reads root and nested instruction files through Pi’s `ExecutionEnv` and adds their directory scopes to the prompt. It discovers skills in `.pi/skills` and `.agents/skills`. The Pi Coding Agent library parses the skill metadata and formats the list for the model. The agent can then read a selected skill’s full instructions from the checkout. [Context loader](../src/runtime/context.ts)

**Pi Durable runs the agent loop.** It opens the task’s conversation, calls the selected model through Pi AI and dispatches `read`, `write`, `edit` and `bash` sequentially for that task. Those tools reach the sandbox filesystem and shell through the Pi Env daemon over an OpenSandbox execd connection. The default model is `minimax/MiniMax-M3`. [Session setup](../src/runtime/session.ts) · [Sandbox connection](../src/workspaces/opensandbox.ts)

## A task from submission to review

1. **Accept and schedule.** Hono checks repository access, resolves the base branch to a commit and records the task and initial instruction before returning HTTP 202. A PostgreSQL advisory lock gives one controller ownership. Its background loop claims queued tasks up to the configured limit (two by default) and reconciles interrupted work. [Task API](api.md) · [Scheduler](../src/tasks/scheduler.ts)
2. **Edit and checkpoint.** The controller seeds the sandbox with a Git bundle of the pinned base. The checkout and `.git` live on the container’s writable layer because native Docker snapshots omit mounted volumes. Before a write, edit or shell command, it records the operation. After execution it checks for active writers, computes a digest of the checkout including `.git`, and requests a native Docker snapshot. It restores that snapshot in a temporary sandbox and compares digests. Only then does it select the checkpoint in PostgreSQL and release the tool result to Pi. A shell command can change files even when it exits with an error. [Workspace recovery](../src/runtime/recovery.ts) · [Database](database.md)
3. **Verify and publish.** The controller runs the repository’s configured verification command in the sandbox and records the tested commit and tree. On success, the trusted publisher validates the exported Git bundle against the pinned base, commit and tree in a clean repository. It pushes only if the task branch still has its expected head and records publication once GitHub confirms the PR head. [Verification](../src/tasks/verification.ts) · [Git publisher](../src/github/publish.ts)
4. **Wait for review.** An open PR releases the task’s execution slot. An authorized review comment or an eligible CI failure can resume the same conversation and checkout. A human decides whether to merge. [GitHub feedback](../src/github/feedback.ts)

## Recovery and verification

After a restart, the controller reopens the Pi journal and restores the selected checkout when the task resumes. If a shell command stopped after a possible external side effect, the task waits for an operator to record what happened. Snapshot images live on the Docker host, so recovery on another host also requires the images and OpenSandbox metadata. The trusted local CLI uses verified checkout archives in place of native snapshots. [Recovery and backups](operations.md#back-up-and-restore)

A live MiniMax M3 turn and native sandbox replacement have been verified. The two-task integration test uses real PostgreSQL and Docker with simulated model and GitHub responses. Live GitHub App publication still needs verification. [Archived verification results](plans/operations.md#verification-evidence) · [Original planning architecture](plans/architecture.md)
