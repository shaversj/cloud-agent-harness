# Task API

Use the task API to submit a repository change, follow its progress and steer the same conversation after a disconnect. All paths are relative to the harness’s HTTPS origin.

## Endpoint reference

All `/api/*` calls use HTTP Basic authentication over TLS. A task is visible to its owner while the repository is configured and the owner retains access. Every API POST requires `X-Requested-With: cloud-agent-harness`. Browser writes must come from the same origin. Send JSON bodies with `Content-Type: application/json` (curl’s `--json` sets it).

| Method and path | Request | Successful response |
|---|---|---|
| `GET /api/repositories` | — | `200 {repositories}` with each allowed `slug` and `baseBranch`. |
| `GET /api/models` | — | `200 {models}` with `provider`, `modelId`, `name` and `isDefault`. |
| `GET /api/factory/items` | — | `200 {items}` with shared cards for the caller’s allowed repositories, newest first. |
| `POST /api/factory/items` | `repository`, single-line `title` (1–160 characters), `instruction`. Idempotency key required. | `201 {item}` with the backlog card. |
| `POST /api/factory/items/{id}/dispatch` | Empty body or `{}`. | `202 {item}` with the claimant and current task phase. An already claimed card returns its existing assignment. |
| `GET /api/tasks` | — | `200 {tasks}` with visible task summaries. |
| `POST /api/tasks` | `repository`, `instruction`, optional `model`. Idempotency key required. | `202 {task, url}`. An identical retry returns the existing task. |
| `GET /api/tasks/{id}` | Optional `before` query parameter. | `200 {task, entries, usage}`, with `before` when more history is available. |
| `GET /api/tasks/{id}/events` | — | `200 text/event-stream` with named `snapshot` and `heartbeat` events. |
| `POST /api/tasks/{id}/messages` | `instruction`. Idempotency key required. | `202 {taskId, accepted}`. |
| `POST /api/tasks/{id}/cancel` | Empty body or `{}`. | `202 {taskId, action}` with `action` set to `cancel`. |
| `POST /api/tasks/{id}/resume` | Empty body or `{}`, or both `operationId` and `disposition`. | `202 {taskId, action}` with `action` set to `resume`. |

Task summaries expose the pinned `baseSha`, task `branch`, execution `generation`, `deadline` and remaining CI attempts (`ciRemaining`). A checkpoint exposes its `kind` and `digest`. Verification exposes `command`, `exitCode`, bounded `output`, tested `commit` and `tree`. Use `publishedSha` and `prUrl` to identify what reached GitHub. Checkpoint, verification and publication fields can be null.

### Factory cards and task ownership

A card shares its title, original instruction, repository, submitter (`createdBy`), claimant (`assignee`), board stage and underlying task `phase`. Verification exit code, published SHA and PR URL appear when available. Only the claimant gets a non-null `taskId` and access to the task’s transcript and controls. Direct task submissions stay in the owner’s task list.

Creating a card uses the submitting user’s idempotency key. Claiming uses the card ID itself. The first successful claim pins the base commit and queues one task with the default model. Concurrent claims and retries return that same assignment.

### Retries and errors

`Idempotency-Key` accepts 1–128 ASCII letters, digits, underscores, periods or hyphens. Task creation scopes the key to the authenticated user. Messages scope it to the task. Reuse the same key and input after a transport failure. A changed payload with a used key produces `409`. Use a new key for a genuinely new request.

API errors return a JSON object such as `{"error":"Recovery operation changed"}`.

| HTTP status | Client action |
|---|---|
| `400`, `413`, `415` | Check fields, UUID, cursor, key, body size and content type. JSON bodies are limited to 64 KiB. Instructions and dispositions must contain non-whitespace text, have at most 32,768 UTF-16 code units and contain no NUL. |
| `401`, `403`, `404` | Check credentials for `401`, repository access or write headers for `403`, and task ownership, repository access and ID for `404`. |
| `409` | For a duplicate key, compare the original input. For a control or phase conflict, reload task detail and use its current state and operation ID. |
| `500`, `502` | Check service and upstream availability. When retrying a submission or message, keep its original key. |

### GitHub webhook

Configure the GitHub App to send `POST /hooks/github` with `X-GitHub-Event`, `X-GitHub-Delivery` and `X-Hub-Signature-256`. This endpoint authenticates GitHub by verifying HMAC-SHA256 over the raw request bytes. Its body limit is 1 MiB. A valid delivery returns `202` with an empty body after the receipt is recorded. Feedback eligibility is checked asynchronously. The harness handles new PR conversation comments, eligible completed Actions runs that failed or timed out, and PR closure or merge. [GitHub App configuration](../config/github-app.example.yml)

## Submit and follow a task

The examples use curl and jq in one shell. Set the origin and username for your installation. Curl prompts for the password. Use a repository slug returned by discovery.

```sh
origin=https://agent.example.com
api_user=operator
write_header='X-Requested-With: cloud-agent-harness'
api() { curl --silent --show-error --fail-with-body --user "$api_user" "$@"; }

api "$origin/api/repositories"
api "$origin/api/models"
```

**Submit.** The service pins the configured base branch to a commit and defaults to `minimax/MiniMax-M3`. To select another available model, send `model` as `provider/modelId`. Pick one idempotency key for this logical submission and retain it across retries.

```sh
submission=$(api "$origin/api/tasks" -H "$write_header" \
  -H 'Idempotency-Key: empty-input-001' \
  --json '{"repository":"example/repo","instruction":"Add a regression test for empty input."}')
task_url="$origin$(printf '%s' "$submission" | jq -er '.url')"
printf '%s' "$submission" | jq '{url, phase: .task.phase, model: .task.model}'
```

A successful submission returns `202 Accepted` with `{task, url}` and a matching relative `Location` header. The jq command prints these three fields.

```json
{
  "url": "/api/tasks/3d41dd66-c349-41c5-9f1e-0bca50d25239",
  "phase": "queued",
  "model": "minimax/MiniMax-M3"
}
```

**Observe.** Read the current state once, or open a server-sent events (SSE) connection. Press Ctrl-C to close curl’s stream. The task continues.

```sh
api "$task_url" | jq '{task, entries, before, usage}'
api --no-buffer "$task_url/events"
```

Each connection starts with a `snapshot` event. Its JSON has the same shape as task detail. Subsequent snapshots replace the current view when it changes. A `heartbeat` carries `{}` during idle periods. Reconnect by opening the same URL. The server sends a fresh snapshot even if the client supplies `Last-Event-ID`.

Task detail includes the Factory card title in `task.title` when available. Direct submissions return `null`.

A detail page contains up to 50 transcript entries, oldest first, each with `id`, `kind` and `text`. Assistant entries can include `toolCalls` with an `id` and `name` for each call. A tool result can include `toolResult` with the matching `id`, `name`, and `failed` flag. The text field contains the bounded, redacted output. Calls and results can arrive on different pages.

When the response includes `before`, pass that positive integer to `GET /api/tasks/{id}?before=…` for entries strictly older than the cursor. Stop when the field is absent. Clients retaining older pages can merge entries by ID within the task. The `usage` array reports per-model tokens and `costUsd` when available. A null cost means pricing is unavailable.

**Steer.** Send a new instruction while the agent works or while its PR awaits review. The first admission returns `202` with `{"taskId":"…","accepted":true}`. An identical retry returns `accepted: false` because the instruction is already recorded.

```sh
api "$task_url/messages" -H "$write_header" \
  -H 'Idempotency-Key: empty-input-message-001' \
  --json '{"instruction":"Cover both an empty string and an empty list."}'
```

## Recover or cancel

Read `task.phase`, `reason`, `operationId`, `checkpoint` and `verification` before choosing a recovery action. If `phase` is `attention` or `cancelled` and an operation ID is present, inspect the interrupted operation. Send that exact ID and your account of its outcome. The disposition enters the conversation. The example assumes you confirmed that only the discarded checkout was affected.

```sh
operation_id=$(api "$task_url" | jq -er '.task.operationId')
resolution=$(jq -n --arg id "$operation_id" \
  --arg note 'Confirmed the command only wrote to the discarded checkout. Resume from the verified checkpoint.' \
  '{operationId: $id, disposition: $note}')
api "$task_url/resume" -H "$write_header" --json "$resolution"
```

For an eligible task with no pending operation ID, send `{}` to `/resume`. To request cancellation, send `{}` to `/cancel`. Both return `202` with `taskId` and `action`. After a lost response or a `409`, fetch the task again before deciding whether to retry. Cancellation can take time while the service reconciles a sandbox or an in-flight publication. [Recovery procedures](operations.md#recover-a-task)

| Phase | What a client can do |
|---|---|
| `queued`, `preparing`, `running`, `publishing` | Observe, enqueue an instruction, or request cancellation. A queued instruction can run in a later turn. |
| `waiting` | Open `prUrl` for review. A new instruction, authorized PR comment or eligible CI failure can queue another turn. |
| `attention` | Inspect the reason. A failed verification with no pending operation can accept a corrective message. Other cases require explicit resume or cancellation. |
| `cancelling` | Poll or stream until cleanup finishes. |
| `cancelled` | Resume explicitly to continue from the selected checkpoint when one exists. |
| `completed` | Inspect the final verification and PR, if present. This phase is terminal. |
