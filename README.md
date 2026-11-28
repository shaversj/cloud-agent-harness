# Cloud Agent Harness

Cloud Agent Harness is a self-hosted coding agent that runs on a single Docker host. Choose a GitHub repository and describe a change through the web UI or REST API. The harness runs Pi Durable in a Node.js service, edits an isolated checkout, and runs the repository’s verification command before opening a pull request for human review.

## Features

- **Resume interrupted work.** PostgreSQL 19 preserves the conversation, and verified OpenSandbox snapshots restore the checkout, including uncommitted edits.
- **Run tasks in parallel.** Each task starts from a pinned commit in its own sandbox. You choose how many tasks can run at once.
- **Use project instructions and skills.** The agent reads directory-specific `AGENTS.md` files and discovers skills in `.pi/skills/` and `.agents/skills/`.
- **Steer a running task.** Reopen its URL to follow the transcript or send a new instruction. Work continues when you close the browser.
- **Respond to review and CI.** Authorized PR comments and failed runs from eligible GitHub Actions workflows can resume the same conversation and produce a new tested commit on the same PR. A human decides when to merge.
- **Choose a model per task.** MiniMax M3 is the default. You can select another model from your configured Pi AI providers.

![The Node.js control plane runs Pi, calls MiniMax M3, stores task history in PostgreSQL, and edits an isolated OpenSandbox checkout. It publishes tested commits to GitHub, where review and CI feedback can resume the task.](docs/system-overview.svg)

For details on checkpoint recovery and how the tested commit reaches the pull request, see the [architecture guide](docs/architecture.md).

## Run on one Docker host

Use Node.js 24, Git, Make, Docker Engine on Linux and Docker Compose with support for inline configs. The example reserves `172.31.247.0/24` for the private sandbox control network. Run one OpenSandbox lifecycle server per Docker daemon. The local development and provider test instructions also cover macOS.

1. Install dependencies and build the workload image. The container includes Git, Python, Node and the pinned Pi Env daemon. Add tools required by your repositories to its Dockerfile and rebuild it before starting tasks.

   ```sh
   npm ci
   make workspace-image
   ```

2. If this is a new installation, copy `.env.example` to `.env` and restrict its permissions. In `.env`, replace the `WORKSPACE_IMAGE` line with the one printed by `make workspace-image`. Update this setting whenever you rebuild the image. Supply independent PostgreSQL, lifecycle and user passwords, the MiniMax API key, the GitHub App ID, signing-key file and webhook secret. Mount a private key readable by the app’s UID 1000. Keep the key and operator configuration outside version control.
3. Copy [the repository and user configuration](config/harness.example.json) to a private file and set `HARNESS_CONFIG_PATH` to its path. Set each repository’s installation ID, base branch, one verification command, eligible workflows and allowed users. The default model is `minimax/MiniMax-M3`. Configure other Pi AI providers through `CONTROLLER_ENV_FILE`. Remote dependency egress starts closed. List any required dependency hosts explicitly.
4. Install the GitHub App on the selected repositories with the permissions and events in [the App example](config/github-app.example.yml). Set its webhook URL to `https://YOUR_HOST/hooks/github`. For a public deployment, set the public hostname and bind address so GitHub can reach the TLS edge. The default listens on loopback.
5. Run `make up` to start the services and wait for readiness. Open the HTTPS address, sign in with a configured user, choose a repository and submit a task. Verification results, the PR link and recovery actions appear in the task view.

## Submit through the API

The API uses HTTP Basic authentication over TLS. Omit the optional `model` field to select MiniMax M3. Reuse the same idempotency key and payload when retrying an uncertain submission. Curl prompts for the operator password.

```sh
curl --user operator --json '{"repository":"example/repository","instruction":"Add a test for an empty input."}' \
  -H 'X-Requested-With: cloud-agent-harness' \
  -H 'Idempotency-Key: empty-input-test-1' \
  https://agent.example.com/api/tasks
```

A 202 response includes the task URL. Use it to follow the transcript, steer the agent and recover an interrupted task. Authorized PR comments and eligible failed GitHub Actions runs feed into the same conversation. The CI retry budget defaults to two per task. [Task API guide](docs/api.md)

## Try the trusted local runner

Use a separate development database and data directory. Start PostgreSQL with `docker compose up -d --wait postgres`, set `DATABASE_URL` to that PostgreSQL 19 database, and export `MINIMAX_API_KEY` or credentials for the provider in `HARNESS_MODEL`. The local command needs Git and `lsof`. It imports the repository’s current commit and writes into a private checkout. Set `HARNESS_VERIFY` to the repository’s verification command.

```sh
export HARNESS_VERIFY='npm test'
npm run local -- run /absolute/path/to/trusted-repository 'Handle an empty input'
npm run local -- resume TASK_ID
npm run local -- restore TASK_ID /absolute/path/to/new-checkout
```

The local runner prints the task ID on submission and the verified checkpoint on completion. The host’s content-addressed archive preserves uncommitted and staged changes. The cloud API exposes only OpenSandbox execution.

## Verify the installation

| Command | Evidence |
|---|---|
| `npm run typecheck` | TypeScript against the pinned Pi and OpenSandbox public packages |
| `npm test` | Storage, task control, Git publication, signed feedback, recovery and browser fixtures. Point `DATABASE_URL` at a disposable PostgreSQL 19 database. Browser checks require Chrome or `CHROME_BIN`. |
| `npm run test:opensandbox` | Real Docker, Pi Env conformance, network isolation, native snapshots and replacement after sandbox loss |
| `npm run test:opensandbox -- test/integration/native-task.test.ts` | Concurrent tasks, verified bundles, signed feedback and CI across native restores. The model and GitHub responses are fixtures. Also needs the disposable PostgreSQL database. |
| `npm run test:compose` | Start the packaged services on disposable Docker engines and exercise maintenance restore. Requires a Docker environment that supports the test’s privileged nested engines. |
| `npm run test:github:live` | Creates a branch and opens a PR. Set `GITHUB_TEST_REPOSITORY`, `GITHUB_TEST_INSTALLATION_ID`, `GITHUB_APP_ID` and `GITHUB_APP_KEY_FILE` for the designated test repository. Set `GITHUB_TEST_BASE` if its base branch differs from `main`. |
| `npm run test:minimax` | Live MiniMax coding turn and usage, when `MINIMAX_API_KEY` is configured |

For a stopped task or a host replacement, see [task recovery](docs/operations.md#recover-a-task) and [backup and restore](docs/operations.md#back-up-and-restore).
