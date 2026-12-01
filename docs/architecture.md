# Cloud agent harness architecture

One Node.js service owns a coding task from submission through pull request review. Pi Durable runs the conversation inside that service. Each remote task gets a private OpenSandbox checkout. PostgreSQL holds the conversation and a reference to the last verified checkout, so a developer can close the browser and return to the same task.

```mermaid
flowchart TB
    Developer["Developer"] -->|Browser · Pi TUI · REST client| Edge["Caddy · HTTPS"]
    GitHub["GitHub"] -->|Signed webhooks| Edge
    Edge --> App["Node.js control plane service<br/>Hono · scheduler · Pi libraries · Git publisher"]
    App -->|Git and App API| GitHub
    App -->|Factory items, tasks and Pi journal| DB[("PostgreSQL 19")]
    App -->|Pi AI| Model["Model provider<br/>MiniMax M3 by default"]
    App -->|Lifecycle API| Lifecycle["OpenSandbox service"]
    Lifecycle -->|Create, snapshot, restore| Workspace["Task sandbox<br/>/workspace and .git"]
    App -->|Pi Env tools over execd| Workspace
```

## What runs where

Docker Compose runs four long-lived services on one host. Caddy terminates TLS. The Node.js 24 service serves the UI, REST API, event streams and GitHub webhook through Hono. PostgreSQL 19 stores tasks, inputs, operation records and Pi’s conversation journal. The OpenSandbox lifecycle service owns the Docker socket and creates task sandboxes on demand. Model credentials and the GitHub App signing key stay in the Node.js service. [Compose configuration](../compose.yaml) · [Service entry point](../src/main.ts)

**The factory coordinates shared work.** The browser board at `/factory` and the Pi TUI on a developer’s machine call the same Hono endpoints. A repository member can post an instruction to the backlog. Claiming the card queues one ordinary harness task, even when two developers claim it together. The board reads the task’s phase, verification result and PR link. The task page embeds a React assistant-ui thread, bundled by Vite and served by Hono. It renders the existing SSE snapshots. Follow-ups from the claimant go to the existing Pi Durable conversation. [Factory API](api.md#factory-cards-and-task-ownership) · [Terminal client](../src/tui.ts)

**Each task keeps the instructions and skills it starts with.** Before the first turn, the harness reads scoped `AGENTS.md` files and discovers skills in `.pi/skills` and `.agents/skills` through Pi’s `ExecutionEnv`. The Pi Coding Agent library parses the metadata and formats the skill list. The harness saves the instructions, advertised skill manifests and their companion files in the same Pi commit that creates the conversation. The capture covers files in each selected skill’s directory, up to 4 MiB of file contents and relative paths per task. It skips `.git` and `node_modules`, including files and directories reached through symlinks into them. [Resource capture](../src/runtime/context.ts)

On later turns, including after a restart or PR feedback, the prompt and Pi’s `read` tool use the saved versions. Ordinary source reads, edits and shell commands use the live checkout. A new task picks up changed instructions and skills. For conversations created before resource pinning, the first reopen captures the current checkout and records that baseline in the prompt diagnostics. [Resource reads](../src/runtime/resource-snapshot.ts) · [Session setup](../src/runtime/session.ts)

**Pi Durable runs the agent loop.** It opens the task’s conversation, calls the selected model through Pi AI and dispatches `read`, `write`, `edit` and `bash` sequentially for that task. Live checkout operations reach the sandbox filesystem and shell through the Pi Env daemon over an OpenSandbox execd connection. The default model is `minimax/MiniMax-M3`. [Session setup](../src/runtime/session.ts) · [Sandbox connection](../src/workspaces/opensandbox.ts)

## A task from submission to review

1. **Accept and schedule.** Hono checks repository access, resolves the base branch to a commit and records the task and initial instruction before returning HTTP 202. A PostgreSQL advisory lock gives one controller ownership. Its background loop claims queued tasks up to the configured limit (two by default) and reconciles interrupted work. [Task API](api.md) · [Scheduler](../src/tasks/scheduler.ts)
2. **Edit and checkpoint.** The controller seeds the sandbox with a Git bundle of the pinned base. The checkout and `.git` live on the container’s writable layer because native Docker snapshots omit mounted volumes. Before a write, edit or shell command, it records the operation. After execution it checks for active writers, computes a digest of the checkout including `.git`, and requests a native Docker snapshot. It restores that snapshot in a temporary sandbox and compares digests. Only then does it select the checkpoint in PostgreSQL and release the tool result to Pi. A shell command can change files even when it exits with an error. [Workspace recovery](../src/runtime/recovery.ts) · [Database](database.md)
3. **Verify and publish.** The controller commits pending changes and runs the repository’s configured verification command in the sandbox. The agent can supply a public title and summary for that commit. The publisher validates the Git bundle against the pinned base, tested commit and tree. It builds the PR description from the tested commit message, with a changed-file summary as a fallback. Later pushes refresh the Factory verification section and preserve the reviewer’s description. Publication finishes once GitHub confirms the expected PR head. [Verification](../src/tasks/verification.ts) · [Git publisher](../src/github/publish.ts)
4. **Wait for review.** An open PR releases the task’s execution slot. An authorized review comment or an eligible CI failure can resume the same conversation and checkout. A human decides whether to merge. [GitHub feedback](../src/github/feedback.ts)

## Recovery and verification

After a restart, the controller reopens the Pi journal and restores the selected checkout when the task resumes. If a shell command stopped after a possible external side effect, the task waits for an operator to record what happened. Snapshot images live on the Docker host, so recovery on another host also requires the images and OpenSandbox metadata. The trusted local CLI uses verified checkout archives in place of native snapshots. [Recovery and backups](operations.md#back-up-and-restore)

A live MiniMax M3 turn and native sandbox replacement have been verified. The two-task integration test uses real PostgreSQL and Docker with simulated model and GitHub responses. Live GitHub App publication still needs verification. [Archived verification results](plans/operations.md#verification-evidence) · [Original planning architecture](plans/architecture.md)
