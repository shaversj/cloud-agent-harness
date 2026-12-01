# PostgreSQL storage

PostgreSQL 19 records **what the harness should do next** in the `app` schema and **what Pi has already recorded in the conversation** in the `pi` schema. A task can exist in the queue before it has a Pi journal. The checkout itself lives in an OpenSandbox snapshot or a local archive. Restoring a task on another host requires both the database and the referenced workspace data. [Backup and restore](operations.md#back-up-and-restore)

## Follow one task through the database

A factory card can wait in the backlog without a task or Pi journal. Claiming it locks the card and writes its task, initial input and task link in one transaction. Its board stage then follows the linked task’s phase.

1. **Submission.** The API inserts an `app.tasks` row and the initial `app.inputs` row in one transaction. The task UUID is the API ID. The unique pair `(owner_name, request_key)` identifies a retried submission, and `request_hash` detects a different repository, model or instruction submitted under that key.
2. **Execution.** Claiming the queued task increments its `generation`. When the scheduler opens Pi storage, it passes the same task UUID as text to `pi.tasks.task_id`. This is an application-level link. Inside Pi, conversation and entry IDs are scoped to that task. The root conversation’s first commit also stores its instructions and skill files in the `harness.checkout-resources` document. The adapter replays `pi.commits` in sequence order to rebuild conversation state, including those resources. [Pi storage adapter](../src/store/pi-postgres.ts)
3. **Input delivery.** The scheduler submits an input to Pi using its persisted `request_id`, then marks it delivered in the catalog. If the service stops between those writes, the next owner uses the same ID and Pi can recognize the previous admission. Cancellation also marks outstanding inputs delivered to suppress them. The Pi journal provides the record of what entered the conversation.
4. **Checkpoint selection.** Before a potentially mutating tool runs, the harness records its intent in `app.operations`. For a native checkpoint, it restores the candidate snapshot and verifies the checkout digest. A single database transaction then checks the generation and pending operation, selects the new checkpoint, queues any superseded native snapshot for cleanup and settles the operation. If the service stops before that transaction commits, the previous checkpoint stays selected and recovery inspects the pending operation. [Catalog implementation](../src/store/catalog.ts)

## Table map

| Table | What it records |
|---|---|
| `app.work_items` | Shared repository backlog with title, instruction and submitter. A unique `task_id` links a claimed card to its run. The task owner is its claimant. |
| `app.tasks` | Task owner, repository, model, phase and generation. `workspace` identifies the current checkout, `checkpoint` identifies the verified recovery point, and `verification` records the tested Git commit and tree. `published_sha` records the revision confirmed on GitHub. |
| `app.inputs` | Initial instructions, user messages and admitted GitHub feedback. `(task_id, request_id)` is unique. |
| `app.operations` | Intent and reconciliation data for an operation such as provision, edit or publish. The key is `(task_id, operation_id)`. The row also records the generation and whether the operation has settled. |
| `app.webhook_receipts` | GitHub delivery IDs, normalized event data and processing attempts. A semantic key lets the harness recognize the same comment or workflow attempt across different delivery IDs. |
| `app.sessions` | The execd pipe session ID associated with a sandbox. Pi conversation history lives in the journal below. |
| `app.retired_snapshots`, `app.cleanup_failures` | Native snapshots awaiting deletion and task cleanup failures awaiting retry. |
| `pi.tasks` | Per-task storage namespace and the highest allocated Pi ID. Persisting this counter prevents reuse of an ID reserved before a crash. |
| `pi.commits` | Append-only journal keyed by `(task_id, seq)`. Each row stores a batch of Pi writes as serialized JSON in a text column, preserving escapes for values such as NUL and unpaired UTF-16 surrogates. |
| `harness_meta.migrations` | Applied SQL migration filenames. |

## Ownership and schema changes

The control plane takes a session-level advisory lock on one PostgreSQL connection before opening writable Pi sessions. That connection serializes harness transactions with synchronous commit enabled. Pi issues commit receipts after PostgreSQL confirms the commit. If the connection drops before confirmation, the service gives up ownership and its replacement reads the durable outcome. Use a separate database for the local runner when the service is running. [Database connection and migration runner](../src/store/db.ts)

Add schema changes as new numbered SQL files. Startup applies pending files in filename order and records them in the same transaction. An existing installation skips filenames it has already recorded, so editing an applied file only affects fresh databases. [SQL migrations](../src/store/migrations/)

For adapter changes, point `DATABASE_URL` at a disposable PostgreSQL 19 instance and run `npm run test:storage`. For changes to checkpoint selection or restart behavior, also run `npm run test:recovery`. Use the [task API](api.md#recover-or-cancel) to inspect a task or record a recovery decision.
