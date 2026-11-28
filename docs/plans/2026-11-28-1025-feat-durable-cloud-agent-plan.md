---
title: Durable Cloud Coding Agent - Plan
type: feat
date: 2026-11-28
deepened: 2026-11-28
artifact_contract: ce-unified-plan/v1
product_contract_source: user-project-brief
execution: code
---

# Durable Cloud Coding Agent - Plan

## Goal Capsule

A developer can delegate a repository change, disconnect, and come back to a pull request showing what changed and which checks ran. The same conversation can address feedback even after the service restarts or its sandbox is replaced.

Use Pi Durable for the agent loop, PostgreSQL 19 for task and conversation state, and MiniMax M3 as the default model. Run remote work in OpenSandbox on a self-hosted Docker runtime and send changes to GitHub for review. Build in the four milestones below. Treat each milestone as a working vertical slice within one implementation change. The operator runs the service and supplies provider credentials. Only a human merges a PR.

The first milestone ends with a process-kill test against a real local checkout. The second restores an OpenSandbox native Docker snapshot into a replacement sandbox and resumes the same Pi conversation. Those results determine whether the proposed storage and transport boundaries are fit for GitHub integration. The design and upstream compatibility matrix are in the [architecture document](architecture.md).

---

## Product Contract

### Problem frame

A terminal session couples the developer's availability to the agent's work. Saving the conversation alone still leaves a developer to reconstruct uncommitted edits after a sandbox disappears. The handoff is complete when someone can inspect a tested change, steer it, and decide whether to merge.

### Requirements

| ID | Capability | Observable outcome |
|---|---|---|
| R1 | Headless coding | A natural-language task can explore a repository, follow applicable `AGENTS.md` and skills, edit files, run tests and use local Git. |
| R2 | Durable conversation | PostgreSQL 19 preserves the task, conversation and admitted instructions across process termination. The developer can see the outcome of an interrupted tool. |
| R3 | Recoverable workspaces | Trusted local development and isolated OpenSandbox execution use the same tool behavior. A verified local archive or a native OpenSandbox snapshot restores acknowledged changes, including uncommitted work. |
| R4 | Asynchronous control | Submission returns before execution completes. Multiple tasks run up to a configured limit. Operators can bound duration and recover or clean up resources. |
| R5 | GitHub delivery | The application clones the selected repository, publishes a task branch, creates or updates one PR and cleans up when review ends. |
| R6 | Feedback and CI | Verified, deduplicated webhooks from authorized reviewers or relevant failed CI resume the same conversation. An absolute remediation budget limits repeated attempts. |
| R7 | Developer access | The authenticated UI and REST API support repository/model selection, task submission, listing, details, messages, cancellation and resumption. SSE shows messages and tool activity. |
| R8 | Models and operations | New tasks default to `minimax/MiniMax-M3`. Developers can select another configured Pi AI model. Tasks report usage and cost when available. Operations include structured correlated logs, scoped credentials, Docker Compose and operational documentation. |

### Scope and assumptions

The first deployment serves a single trusted team on one Linux Docker host with persistent local storage. OpenSandbox is the selected remote provider. Local execution is an operator-enabled development mode for trusted repositories. The initial CI integration consumes GitHub Actions failures. An authorized human's new PR conversation comment is the initial feedback channel. Inline review threads and third-party check providers can follow.

GitHub remains the merge authority. Advanced subagents, arbitrary repository-supplied executable extensions, horizontal control-plane replicas and a separate workflow engine are outside the MVP. Milestone 1 must prove the PostgreSQL adapter against Pi Durable’s storage contract and measure the cost of checkpointing a representative dirty checkout. Milestone 2 must prove compatibility of the OpenSandbox pipe with Pi Env and measure native snapshot capture, verification and restore on the target Docker host.

---

## Planning Contract

### Key technical decisions

- KTD1. **Make each task the unit of recovery.** Keep the application catalog and Pi state in separate schemas in PostgreSQL 19. Bind each Pi `Storage` instance to one task ID, including all IDs, cursors and scans, so each task reopens its own root. Before any writable Pi open, acquire a session-level advisory lock on a dedicated database connection. Serialize durable writes on that connection. Loss of ownership stops dispatch and terminates the worker. The next owner fences old activity and reconciles pending effects before resuming. Qualify Pi IDs with the task ID in URLs and logs. [Pi Storage contract](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/durable/src/types.ts#L1367-L1393) · [PostgreSQL advisory locks](https://www.postgresql.org/docs/19/explicit-locking.html#ADVISORY-LOCKS)
- KTD2. **Use matched, public Pi packages.** Start with Node 24 LTS and the Pi 1.7.0 release family, pinned with a lockfile. Use Durable tools, prompt sections, compaction, per-conversation usage and Pi AI’s model catalog. Select provider `minimax` and model ID `MiniMax-M3` by default in the runner, API, UI and Compose deployment. Read `MINIMAX_API_KEY` on the control plane. An unavailable selected model produces an explicit error. Implement sandbox-aware context discovery and reuse Coding Agent's public parsing and formatting functions. The runtime matrix names the APIs and the historical dependencies to avoid. [Compatibility matrix](architecture.md#component-reuse-and-compatibility)
- KTD3. **Prove a small remote adapter.** Use the published `@alibaba-group/opensandbox@1.2.1` TypeScript SDK and matching Docker lifecycle server. Try Pi Env's published daemon over execd's binary WebSocket pipe. Keep provider operations outside the agent's tool registry. Pin the images by digest after the compatibility probe. The tool contract includes positional reads, directory iteration, process output and cancellation. A successful shell echo alone cannot establish compatibility. [OpenSandbox release](https://github.com/opensandbox-group/OpenSandbox/releases/tag/release-1.2.1) · [Pipe framing](https://github.com/opensandbox-group/OpenSandbox/blob/db708c218771a8d311356f0e96552c15df6e097a/components/execd/PTY.md)
- KTD4. **Make a successful tool result a workspace durability boundary.** Serialize tools per task while allowing tasks to run concurrently. For every potentially mutating call, record intent before execution, then quiesce writers and capture the workspace. On OpenSandbox, create a native Docker snapshot and verify the checkout digest in an isolated restore after the snapshot reaches `Ready`. On the local runner, verify a content-addressed archive. Atomically select the verified checkpoint in PostgreSQL before releasing the tool result. Include nonzero shell exits that changed files. An uncertain external shell effect pauses for inspection. Preserve the previous complete checkpoint until its successor is verified. [Checkpoint contract](architecture.md#acknowledged-edits-survive-sandbox-replacement)
- KTD5. **Persist actions before delivery.** Use a transactional PostgreSQL inbox for user commands and hooks and operation records for provisioning, publishing and cleanup. One TypeScript background loop in the Node.js service reconciles pending operations and claims queued tasks up to the concurrency limit. Browser messages, authorized PR comments and eligible CI failures enter the same deduplicated path to the task’s Pi conversation. Record a stable application ID before invoking Pi or another service. Reconcile against actual state following an ambiguous result. Application records drive lifecycle. Pi owns conversation and admission semantics through the storage adapter.
- KTD6. **Keep GitHub authority on the control plane.** Clone/fetch through a clean, host-controlled Git context. Transfer repository content into the sandbox without installation credentials. Local Git commands operate on that checkout. Transfer a bounded Git bundle for the tested commit from the verified task workspace. Validate it against the recorded base, commit and tree in a clean publisher with hooks disabled, trusted config and a fixed installation/repository/branch destination. Agent-controlled remotes, hooks, attributes, credentials and configuration never enter the trusted publisher's execution context. [GitHub installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- KTD7. **Stream a recoverable view.** A connection receives task state and a scrubbed Pi conversation snapshot, followed by updates. Reconnect sends a replacement snapshot even when a browser supplies `Last-Event-ID`. Page older transcript entries using stable entry IDs. Transient output need not have an exactly-once delivery guarantee. This removes the need for a second transcript or message broker. [Pi watch semantics](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/durable/README.md#watching-a-conversation)

### Task lifecycle

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Preparing
    Preparing --> Running
    Running --> Publishing: verified change
    Running --> Completed: initial task with no change
    Running --> WaitingForReview: no change on existing open PR
    Publishing --> WaitingForReview: branch and PR reconciled
    WaitingForReview --> Queued: authorized feedback or eligible CI
    WaitingForReview --> Completed: closed or merged
    Running --> NeedsAttention: failed checks or uncertain effects
    Preparing --> NeedsAttention: restore or provision failed
    Publishing --> NeedsAttention: divergent branch
    NeedsAttention --> Queued: developer resolves and resumes
    Queued --> Cancelling
    Preparing --> Cancelling
    Running --> Cancelling: cancel or deadline
    Publishing --> Cancelling
    WaitingForReview --> Cancelling
    NeedsAttention --> Cancelling
    Cancelling --> Cancelled: work quiescent
    Cancelled --> Queued: explicit resume
```

Cancellation applies to every nonterminal phase, including queued work and publication. A closed PR takes precedence over pending feedback from any phase. Keep cleanup as a separate retryable operation so a failed delete cannot reopen the task. During restart, reconcile cancellations, sandbox identity, pending effects and checkpoints **before** calling a Pi method that starts scheduling. A task waiting for review holds its checkpoint, conversation and PR binding while its sandbox may be destroyed.

### Control API

| Route | Contract |
|---|---|
| `GET /api/repositories`, `GET /api/models` | Return the repositories and provider/model IDs available to the authenticated caller. Mark the default model in the catalog. Resolve the base branch to an immutable SHA at task creation. |
| `POST /api/tasks` | Accept repo ID, instruction and optional model reference. If omitted, select `minimax/MiniMax-M3`. Store the resolved provider and model with the task and use them on resume. A caller-scoped idempotency key with the same payload returns the original task. A changed payload conflicts. Return 202 and a stable task URL after the catalog commit. |
| `GET /api/tasks`, `GET /api/tasks/:id` | Return authorized task summaries or details including checkpoint/recovery status, current phase, usage, check results and PR URL. Support paged transcript history. Reading an idle task cannot wake it. |
| `POST /api/tasks/:id/messages` | Persist each instruction once. Steer at the next supported boundary while busy. Queue a fresh input on the same conversation while waiting for review. |
| `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/resume` | Persist desired state and return a transition receipt. Cancel suppresses pending work. Resume schedules the eligible existing conversation and restores its workspace. For an uncertain effect, require the authorized developer's disposition and matching operation ID with the resume request. Persist this evidence and provide it to the next turn. A stale operation ID conflicts. A terminal PR or incompatible state yields a conflict. |
| `GET /api/tasks/:id/events` | Authenticated SSE with initial snapshot, updates and heartbeat. A slow or disconnected client releases its subscriber and can reconnect. |
| `POST /hooks/github` | Verify the signature on raw bytes, persist delivery and acknowledge quickly. Dispatch asynchronously after checking the event, sender, repository and current PR. |

---

## Implementation Units

### U1. Run a real coding turn in a local checkout

**Milestone 1 · R1, R2, R8 · Starts the build.** Create `package.json`, the lockfile, `src/runtime/session.ts`, `src/runtime/context.ts`, `src/workspaces/local.ts` and `test/runtime/local-coding.test.ts`. Start the local runner against the PostgreSQL service in `compose.yaml` with `DATABASE_URL`. Pi Durable 1.7.0 has no bundled PostgreSQL backend. Implement its public `Storage` interface in `src/store/pi-postgres.ts` with versioned SQL migrations. Build the model list from configured Pi AI providers. Use a scripted provider for repeatable crash and prompt tests. [Pi storage backends](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/durable/README.md#storage) · [Pi AI MiniMax provider](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/ai/src/providers/minimax.ts)

1. On first input, use the task environment to load root instructions and applicable nested instructions before edits in those subtrees. Read repository-local skill catalogs from `.pi/skills` and `.agents/skills`, deduplicate names deterministically, and fetch each selected body through the same environment. Bound reads and reject canonical paths outside the checkout.
2. In a fixture repository place contradictory instructions and a same-named skill on the host and in the checkout. Assert that the root and nested rules, valid skill and its relative resource come from the checkout. Confirm malformed metadata is diagnosed and hidden skills are absent from model discovery.
3. Drive a turn through read, edit, bash, tests and a local Git diff. Force compaction and reopen the same root. Check that model selection, history and usage survive. Test explicit model selection and the unknown-price display with fixtures.
4. In `test/store/pi-postgres.test.ts`, run Pi’s exported `registerStorageConformance` against real PostgreSQL 19. Exercise independent task roots, paginated reads and monotonic IDs after reopening. A refused batch preserves the preceding valid batches. Emit receipts only for confirmed commits. Interrupt a connection during commit and reconcile from durable records before resubmitting anything. [Pi conformance suite](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/durable/src/testing/index.ts)
5. With a configured MiniMax key, run a live turn using the default selection. Require `minimax/MiniMax-M3` in the transcript, a successful coding-tool call and recorded token usage. Report a skipped live check when credentials are absent.

**Exit evidence.** The local fixture changes as requested, its assertions pass, the PostgreSQL storage suite passes, and the transcript identifies the model, repository context, tool calls and verification result. Record the live M3 check separately.

### U2. Recover the conversation and the dirty checkout together

**Milestone 1 · R2, R3 · Depends on U1.** Create `src/store/catalog.ts`, `src/workspaces/checkpoint.ts`, `src/runtime/recovery.ts` and `test/recovery/process-loss.test.ts`. Record the checkpoint kind, reference, generation and expected checkout digest in PostgreSQL. For the local runner, store a content-addressed archive on the host volume with a manifest for Git objects, index, working files and untracked project files. Include ignored project inputs unless a named policy classifies them as disposable outputs or secrets. Surface those exclusions in the task. A deliberate edit to an excluded input must pause with an actionable reason before reporting success. Restore into a fresh private local checkout. Validate paths, symlinks, sizes and digests before adopting imported data. Exclude machine credentials and never extract workspace archives into control-plane directories.

1. Kill the runner with SIGKILL during generation, a shell mutation, after a checkpoint is selected but before Pi settles, and after Pi admission but before the catalog acknowledgement. Reopen the task’s storage namespace in the same PostgreSQL database. Observe one input, the upstream interrupted-tool result where applicable, and a reconciled working tree.
2. Delete the checkout after staging one version of a binary file and leaving another version unstaged. Include a new untracked file, an ignored project input, a symlink, an executable, a deletion and an unpushed commit. Restore and compare file bytes, index, status, modes and Git object IDs.
3. Simulate truncated checkpoint bytes, size-limit overflow and a background writer. Preserve the prior verified checkpoint, halt further mutation and expose the reason. If a crash leaves an uncertain external effect, require a human disposition before another writable turn.

**Exit evidence.** Automated failure-injection tests distinguish graceful close from abrupt termination. The last acknowledged mutation is recoverable with the original checkout gone.

### U3. Prove OpenSandbox lifecycle and the Pi tool transport

**Milestone 2 · R1, R3, R4 · Depends on U2.** Create `src/workspaces/opensandbox.ts`, `src/workspaces/execd-pipe.ts`, `images/workspace/Dockerfile`, `test/workspaces/opensandbox.contract.test.ts` and `test/recovery/sandbox-loss.test.ts`. Run a small real-Docker spike before building the scheduler. Bake a known Pi Env daemon, Git and the fixture toolchain into the Linux workload image. Run the root-owned daemon binary as an unprivileged task user. Keep all model, provider-admin and publication credentials outside the sandbox. Put `/workspace`, including `.git` and the full task checkout, on the container’s writable layer. Place disposable cache mounts outside the checkout. Use OpenSandbox’s native Docker snapshots for every remote workspace checkpoint. [Snapshot and restore design](architecture.md#acknowledged-edits-survive-sandbox-replacement)

1. Through the authenticated lifecycle server, create with task/generation/attempt metadata and a finite TTL, resolve the private execd endpoint on port 44772 and preserve any returned path prefix and endpoint headers. Persist the PTY session ID before opening its holder WebSocket in pipe mode. Use a fixed daemon command and Pi-generated hex handshake token. Delete the old session after a drop. On sandbox teardown poll until deletion is confirmed. Pin the tested private route, authentication method, image digests and SDK version. Keep secret header values out of configuration examples.
2. Exercise the public Pi environment conformance suite and real Durable tools over this bridge. Include invalid UTF-8 and large binary transfers, separated stdout/stderr, backpressure, expired credentials, commands that exceed their deadline and pipe loss. Create a fresh pipe session after a disconnect. Replayed terminal output cannot satisfy a new Pi protocol handshake.
3. Drop the create response, list all metadata matches and adopt one validated instance. Quarantine duplicates. Leave an inconclusive create pending for reconciliation or expiry. Prove two tasks cannot see each other's files, private services, execution endpoints or credentials.
4. Start with a verified base checkpoint and repeat the U2 dirty Git fixture on real Docker. Persist checkpoint intent, quiesce writers, record the expected digest and request a snapshot named for the operation. Poll to `Ready`, compare the checkout digest in a temporary restore, then transactionally select its ID for the active generation before Pi receives the result. Reconcile and remove temporary restores. Confirm a harmless sentinel on an external mount is absent from the snapshot.
5. Destroy the source sandbox both after an acknowledged edit and during a later partial write. Create the replacement with the selected `snapshotId`, apply the original isolation settings, establish a fresh Pi Env connection and verify the digest before enabling tools. Reopen the original Pi conversation and compare the index, files and unpushed commit with the uninterrupted fixture.
6. Drop the snapshot-create response and restart between `Ready` and the catalog commit. Reconcile by operation name and source sandbox ID and adopt exactly one validated match. Exercise asynchronous failure, duplicate matches, an unavailable selected snapshot, a mismatched restore and a stale generation. Preserve the selected checkpoint and pause on unresolved outcomes. Verify that cleanup retains snapshots needed by a waiting PR.

**Exit evidence.** Record provider and image versions, Pi conformance, the snapshot ID, matching pre-capture and restored digests, capture and verification latency, and confirmed cleanup. A fake backend proves scheduler behavior only. A failed bridge blocks remote enablement until a supported transport passes the same tests.

### U4. Admit and control concurrent tasks through REST

**Milestone 2 · R2, R4, R7, R8 · Depends on U2 and U3.** Create `src/tasks/scheduler.ts`, `src/http/tasks.ts`, `src/http/auth.ts`, `src/main.ts` and `test/control/tasks.test.ts`. Serve the Hono app from `src/main.ts` with `@hono/node-server`. Add Basic authentication to all task and discovery routes as soon as they are reachable. Scope reads, writes and streams to the authenticated task owner and allowed repository. Use TLS at the deployment edge, same-origin browser writes with CSRF protection, and a separate signed webhook route.

1. Lose a 202 response, repeat submission and verify one task and one initial Pi input. Submit three tasks with a limit of two. Restart with work queued and prove at most two run. A second owner using a different working directory and the same database fails before opening Pi for writes. Terminate the first owner’s database connection. Prove it stops dispatching, its successor takes the lock, and pending effects are reconciled once.
2. Give a running task additional instructions, close its client, cancel from a second client and then resume. Persist cancellation before stopping work. Drive `abort` to idle, confirm remote termination or teardown, and suppress stale queued actions. Idle answered work takes fresh input. Eligible unanswered work takes Pi continue.
3. Exercise task deadline, concurrency release after restore failure, loss of model credentials, expired sandbox lease and explicit resume. Reject an unauthorized owner's read, control or stream request. Check that a user cannot select the host-local execution target in the cloud API.

**Exit evidence.** Two API-submitted tasks complete independently after their clients disconnect. A restart honors the original capacity, deadlines and desired state.

### U5. Publish a verified branch and reconcile its pull request

**Milestone 3 · R5, R8 · Depends on U4.** Create `src/github/app.ts`, `src/github/publish.ts`, `src/tasks/verification.ts`, `config/github-app.example.yml` and `test/github/publish.test.ts`. Persist the selected base SHA and a unique task branch. Run one configured verification command per repository and capture the tested tree, command, exit status and bounded redacted output. From the selected verified workspace, export a bounded Git bundle for the target commit. For a remote retry, recreate the bundle from the selected snapshot if needed. Import it through a clean publisher and confirm the expected base, exact commit and tested tree before using installation credentials. Failed checks or missing required verification leave the task available for steering. An initial task with a verified empty diff completes without a PR. A no-change feedback turn on an open PR returns to waiting for review.

1. Simulate a lost push response and a successful PR create with a lost response. Persist target SHA, expected prior head and head/base/installation identity in advance. Adopt the intended remote ref or matching PR across open and closed states. A divergent branch, unexpected PR or force push by another actor stops publication.
2. Update an existing PR after a second verified turn. Recheck cancellation, generation, remote head and PR state before the external operation. Reconcile any already-started publication after cancellation or closure. Report its observed effect and suppress subsequent actions.
3. Use a fixture Git hook, configuration change and forged remote to prove agent code cannot read an installation token, redirect a push or run in the trusted publisher. Reject a truncated bundle and a bundle with the wrong commit or tested tree before push. Exercise a restricted token against a designated integration repository before claiming GitHub support.

**Exit evidence.** One task produces one PR with a reviewable diff and check evidence. A human remains responsible for the merge.

### U6. Route GitHub feedback and CI failures into the same conversation

**Milestone 3 · R2, R5, R6 · Depends on U4 and U5.** Create `src/github/webhooks.ts`, `src/github/feedback.ts` and `test/github/feedback.test.ts`. Subscribe to `issue_comment.created`, `workflow_run.completed` and `pull_request.closed`. Configure selected-repository installation access with Contents and Pull requests write, Issues and Actions read, and Metadata read. Fetch only bounded failed-job facts. Treat repository text and CI output as task data. [Event permissions](https://docs.github.com/en/webhooks/webhook-events-and-payloads) · [Webhook signatures](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)

1. Read the original request bytes with Hono’s `c.req.arrayBuffer()` and verify the HMAC-SHA256 in constant time before parsing JSON. Commit a unique delivery ID and a semantic key for the comment or workflow run/attempt before acknowledging. Kill the process between webhook receipt, Pi submission and acknowledgement. A redelivery with the same or a different delivery ID yields one input.
2. Accept an ordinary PR conversation comment from a non-bot reviewer only after checking current repository write-level permission and an open, tracked PR in the installation. Test unauthorized, revoked, self-authored, ordinary issue and closed-PR comments. For Actions failures, allowlist the workflow and verify the run belongs to the current PR head. Use real payload fixtures for PR merge refs. Ignore unprovable associations, stale or successful runs.
3. Expose an operator-configurable remediation limit, default two per task/PR. Persist the effective limit on the task and test a non-default setting across new SHAs and restarts. Reserve budget atomically with admission. Two simultaneous failures cannot exceed it. Cancellation or closure wins over queued feedback. If a merge happens while offline, periodic targeted PR reconciliation submits cleanup and releases resources.

**Exit evidence.** Authorized feedback on an idle PR and an eligible failed CI run each update the original PR and conversation. Duplicate deliveries and unrelated failures have no external effect.

### U7. Expose task state and steering in a minimal web interface

**Milestone 4 · R7, R8 · Depends on U4 through U6.** Create `src/http/events.ts`, `src/web/index.html`, `src/web/tasks.ts` and `test/web/task-flow.test.ts`. Serve the same-origin task list, submission form and task detail view from Hono. Use `streamSSE` for task events and release the viewer’s subscription when the connection closes. Task execution continues independently. Preselect MiniMax M3 on the form and display the actual provider and model on the task. Show messages, tool names and bounded output, verification results, cost when available, PR link, and the reason when work is waiting or blocked. Use the same endpoints as API clients.

1. Submit, navigate away, reopen and steer. For an uncertain effect, show the operation, checkpoint and last observed result. Let the owner record what happened and resume with that disposition, or cancel. Prove that a second tab cannot resolve an obsolete operation. Refresh the authoritative task state after a conflict.
2. Disconnect during an active tool, reconnect after compaction and load earlier transcript entries. Replace the old snapshot, page by entry ID and avoid duplicate messages. Slow observers cannot delay execution. A read-only visit to an idle PR cannot dispatch model work.
3. Render repository text and tool output as untrusted content. Verify redacted values stay out of logs and SSE, an unauthorized stream is denied, and a keyboard-only user can submit, inspect and steer.

**Exit evidence.** A browser test exercises the complete developer workflow using REST and SSE. No CLI action is needed for ordinary task management.

### U8. Ship reproducible deployment and exercise the whole lifecycle

**Milestone 4 · R1 through R8 · Depends on U1 through U7.** Extend the U1 Compose configuration. Create `Dockerfile`, `config/opensandbox.example.toml`, `.env.example`, `README.md`, `docs/operations.md` and `test/integration/compose.test.ts`. Pin the official `postgres:19.0` image by digest, use a named database volume, and require database readiness and successful migrations before starting the scheduler. Keep the application and provider lifecycle server in separate trust domains. Only the latter needs Docker control. Use Docker direct routing on a private bridge, private published ports and enforced workload-to-peer and workload-to-controller network denial. The host-side helper must reach the resolved endpoint. Configure workload egress with the provider's network policy, allowing only operator-approved dependency destinations. Test denial of an unapproved external destination alongside access to a permitted dependency. [OpenSandbox egress](https://github.com/opensandbox-group/OpenSandbox/blob/db708c218771a8d311356f0e96552c15df6e097a/docs/architecture/network/egress.md) OpenSandbox's signed Secure Access mode is Kubernetes-specific. Expose the authenticated application and signed webhook through TLS. [Docker networking](https://github.com/opensandbox-group/OpenSandbox/blob/db708c218771a8d311356f0e96552c15df6e097a/server/opensandbox_server/services/docker/networking.py) · [Secure Access limits](https://github.com/opensandbox-group/OpenSandbox/blob/db708c218771a8d311356f0e96552c15df6e097a/docs/guides/secure-access.md) Document sandbox network isolation, limits, private endpoints, named data volumes, disk use, backup and maintenance restores. Preserve durable sessions and checkpoints across container replacement. Keep the local runner opt-in.

1. Bring up a clean Compose installation using the pinned artifacts. Reject missing credentials and fail closed on an unsupported isolation or storage setting. Verify the sandbox cannot reach PostgreSQL, the Docker socket, the control data mount or privileged provider endpoints, and receives neither database credentials nor the MiniMax key.
2. Submit through the UI, disconnect, replace the application container during a tool, then remove its sandbox. Restore, finish the change, receive feedback and update one PR. After a human merge or close, prove the task has no live workload or unconsumed publish intent.
3. Exercise bounded cleanup retries during provider outage, operator webhook redelivery, and missing pricing data. Stop task writers and cleanup. Back up PostgreSQL, the OpenSandbox snapshot metadata store and the referenced Docker snapshot images as a consistent set. Include local archives for local tasks. Restore onto a fresh Docker host, resolve the saved snapshot ID, verify the checkout digest and reopen the original conversation. Exercise cleanup retries and confirm the selected snapshot survives while review or publication is pending. Check task/conversation/submission/sandbox IDs in structured logs without copying credentials, full prompts or unbounded tool output.

**Exit evidence.** A fresh operator can deploy, submit, inspect, recover, and clean up from the README and example configuration. Record upstream limitations, exact versions and failure conditions beside the test evidence.

---

## Verification Contract

The project starts empty. Establish the following npm scripts as the relevant units land. Storage tests use a disposable PostgreSQL 19 database. Live integration tests use a dedicated operator-authorized repository, disposable OpenSandbox resources and a configured MiniMax account. Record skipped probes explicitly.

| Milestone | Proposed checks | What they establish |
|---|---|---|
| 1 | `npm run typecheck`, `npm test`, `npm run test:storage`, `npm run test:recovery`, opt-in `npm run test:minimax` | Pi storage conformance on PostgreSQL 19, process recovery, admission dedupe and dirty Git-state restoration. The live check verifies a tool call and usage on MiniMax M3. |
| 2 | `npm run test:opensandbox`, `npm run test:control` | Real Docker transport, Pi conformance, native capture, verified restore by snapshot ID, and recovery after source sandbox loss. REST concurrency, limits, authentication and owner fencing. |
| 3 | `npm run test:github` and an opt-in live PR smoke | Signed fixtures cover event permutations. The live App proves permissions, clone/push, one PR, human feedback and CI head matching. |
| 4 | `npm run test:web`, `npm run test:compose` and `npm run test:minimax` in the deployment | Browser controls, SSE reconnect, fresh-host restore of the database and referenced native snapshots, cleanup and the deployed M3 default. Exercise explicit selection with a second live provider when configured. Capture check output and exact versions with the result. |

Compare recovery against an uninterrupted control task. Record task ID, workspace manifest, tested Git tree, Pi submission count, branch head, PR number and remaining sandbox count. Inject a crash immediately before and after each external write. Measure the local archive size and capture time separately from remote snapshot capture, verification restore time and retained Docker image disk use. Use a representative repository and a dirty binary fixture. Record the effect on tool latency before enabling remote execution.

---

## Definition of Done

An operator can reproduce all ten acceptance criteria from the supplied brief. Criteria 1–3 are demonstrated by disconnected submission and two isolated concurrent tasks. Criterion 4 requires a checked change and a real PR. Criteria 5–6 require independent loss of the coordinator process and workspace. Criteria 7–8 require a verified feedback wake and duplicate delivery with one effect. Criteria 9–10 require working browser/API observation and control on a fresh Compose deployment.

The implementation includes source, the tested architecture and component matrix, unit/integration/failure tests, Compose configuration, example GitHub App settings and setup, deployment, recovery and usage documentation. Replace proposed support in the docs with tested version-specific results. Retain useful spike assertions as tests and remove discarded prototype code.
