# Running and recovering the harness

> Archived from the original implementation. For current procedures, see the [operations guide](../operations.md).

## Service ownership

The Hono API, Pi sessions, coordinator and Git publisher share one Node.js process. A session-level PostgreSQL advisory lock gives that process exclusive write ownership. Losing the connection makes the service exit. Compose restarts it, and the new owner reconciles interrupted tasks before reopening them for work. A waiting PR keeps its conversation and verified workspace and releases its concurrency slot.

PostgreSQL 19 holds the catalog, deduplicated inputs, operations and Pi journal. Pi storage rebuilds an in-memory projection of each task’s journal when it opens. Reopen time and memory use grow with the task’s history. The OpenSandbox lifecycle service owns Docker access and stores native snapshot metadata on its own volume. A snapshot’s bytes live in a Docker image on that host. [Database table map](../database.md#table-map)

| Component | Exposed interface | Responsibility |
|---|---|---|
| Caddy | HTTPS | TLS and reverse proxy to the app |
| Hono / Node.js | Task REST API, SSE, signed webhook | User access, task scheduling, Pi ownership, verification and publishing |
| Pi Durable and Pi AI | In-process APIs | Agent loop, model calls, compaction, submission deduplication and tool recovery |
| Pi Coding Agent | Public library helpers | Skill parsing and prompt formatting. The harness discovers instructions and skills in the task checkout through `ExecutionEnv`. |
| OpenSandbox 1.2.1 | Private lifecycle and task execd endpoints | One workload per task, Pi Env pipe, capture, restore and deletion |
| GitHub App | Installation API, Git HTTPS, signed webhooks | Scoped clone and publication, reviewer authorization and Actions evidence |

Use one lifecycle server for each Docker daemon. A second server can remove an egress sidecar that the first server is still provisioning. Linux Compose binds execd on the gateway of the private provider network. The host-run test fixture uses a separate loopback route on Docker Desktop. Repositories that need to download dependencies must list the required DNS names in the operator configuration. Default-deny egress, distinct workload credentials and the workload user are exercised by provider tests.

## Recover a task

1. Read the task phase, generation, operation ID, last selected checkpoint, verification and PR head through the authenticated task endpoint. Reconnecting to the SSE endpoint starts with a fresh snapshot.
2. For remote work, the checkout and `.git` are on the writable container layer. After a potentially mutating tool call the service checks for remaining task processes, computes the checkout digest, takes a native snapshot and verifies it in a temporary replacement. PostgreSQL selects a new checkpoint only after the restored digest matches. The task’s disposable cache mount is outside the checkout. Docker image snapshots omit mounted-volume contents.
3. After workspace loss, the replacement uses the selected native snapshot ID, a fresh execution credential and a new Pi Env session. The service checks the restored digest before enabling tools and reopens the conversation from PostgreSQL. It uses persistent operation metadata to reconcile uncertain provisioning, verification and publication. A mounted volume at the checkout, external Git object directories, background daemons or a digest mismatch break this contract.
4. When the UI reports an ambiguous shell command, inspect its external effects and submit the matching operation ID and a disposition. The disposition becomes input for the next turn. A cancelled or failed task can retain its last verified checkpoint. A task with a closed PR is terminal. Superseded images remain available while a live workspace, selected checkpoint or pending publication references them.
5. A lost Git response is reconciled against the actual task branch and PR. A divergent head requires human inspection. If someone closes the PR during publication, the task completes and records the new commit only when GitHub confirms that the PR head reached it. Only the trusted publisher receives installation credentials. It validates the bundle in a clean bare repository and uses an expected-head lease to publish.

Cancellation can stay in `cancelling` when OpenSandbox may have received a create request. The service polls for that exact sandbox and deletes it if found. A successful lookup after the creation request timeout and sandbox lease expire can confirm it is absent. An API outage delays that confirmation. While a task awaits operator recovery, signed review comments and eligible CI failures stay in the inbox. The service checks their eligibility again before delivering them.

The local runner accepts trusted repositories. Its private archive preserves Git history, index, binary data, untracked files and file modes. It rejects named credential files, external Git references and out-of-tree symlinks. A local task with an open writer or a checkout exceeding the archive budget pauses. Budget defaults are 64 MiB for local checkpoints and Git bundle handoff, and 2 GiB of file content for remote checkout digest verification. A native snapshot captures the wider writable image layer, so keep operator credentials out of the entire workload.

## Back up and restore

Use an exclusive maintenance window. Drain active tasks, stop local runners and stop the app and lifecycle services. Leave PostgreSQL running for the dump. Preserve the deployment configuration and secrets separately. The backup script checks for service ownership, live workloads and provider metadata before copying the database, lifecycle metadata, controller volume and tagged snapshot images. It verifies the selected local archive digest. If local tasks used a host data directory, include their archives at `archives/` in the maintenance data volume or back up that directory separately.

```sh
docker compose stop app lifecycle
sh test/integration/backup.sh backup /absolute/path/to/new-backup
docker compose up -d --wait
```

On the destination, supply the same pinned workload image, operator configuration, signing key and deployment environment. Start with fresh volumes and the same Docker image architecture. Restore the backup before enabling work.

```sh
docker compose up -d --wait postgres
docker compose create --no-build app
sh test/integration/backup.sh restore /absolute/path/to/backup
docker compose up -d --wait
```

Check the task URL, conversation, selected checkpoint and PR after startup. Back up Caddy’s TLS data separately when certificate continuity is required. Docker image listing size includes shared base layers. Measure retained image usage and the size of exported backups independently.

## Verification evidence

| Boundary | Result on November 28, 2026 |
|---|---|
| Live MiniMax M3 | A local Pi Durable session used `minimax/MiniMax-M3` to read a fixture file. The tool returned the expected contents, and Pi recorded nonzero token usage. |
| Pi and PostgreSQL | All 33 upstream storage conformance cases passed on PostgreSQL 19. Dropping an actual commit reply produced zero false receipts. A new owner recovered the committed root. |
| Process loss | Child processes were killed during generation, admission, checkpoint acknowledgement and a partial shell write. Replacement preserved the selected checkout and original submission. The interrupted shell required inspection. |
| Native sandbox | All 29 published Pi Env conformance cases passed. A dirty Git fixture with staged and unstaged binary data, ignored input and an unpublished commit survived source sandbox destruction. Mounted data was excluded. One run measured 572 ms to capture, 2,369 ms to verify and 2,356 ms for replacement and inspection. |
| Local archive | A checkout of the harness source and tests with a 1 MiB dirty binary produced a 2,175,464-byte archive. Capture took 153 ms and restore took 40 ms on the development Mac. |
| Two-task lifecycle | Two native tasks edited separate checkouts. The test validated the actual Git bundles. A signed comment and an eligible failed CI run resumed the same task and produced successive tested revisions. The provider and PostgreSQL were real. The model and GitHub endpoints were fixtures. |
| Browser | Desktop and mobile Chrome exercised authenticated submission, steering, cancellation, SSE reconnect, paged history and two-tab conflict handling. |
| Compose and host replacement | Two independent Linux/arm64 Docker daemons ran on one Docker Desktop VM. The drill removed the source daemon and volumes, then reopened the same task and native snapshot on the destination. It checked signed webhook deduplication, TLS access, network isolation and the local archive. An example snapshot backup used 130,298,880 bytes including the image base. |

Live GitHub App publication still needs verification. The live GitHub smoke creates a uniquely named branch and opens a PR in the explicitly designated test repository. Set `GITHUB_TEST_REPOSITORY`, `GITHUB_TEST_INSTALLATION_ID`, `GITHUB_APP_ID` and `GITHUB_APP_KEY_FILE`, then run `npm run test:github:live`. A reviewer can close the resulting PR.
