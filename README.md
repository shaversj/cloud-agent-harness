# Cloud Agent Harness

Cloud Agent Harness is a self-hosted coding agent that runs on a single Docker host. Choose a GitHub repository and describe a change through the browser, Pi terminal UI, or REST API. The harness runs Pi Durable in a Node.js service, edits an isolated checkout, and runs the repository’s verification command before opening a pull request for human review.

## Features

- **Resume interrupted work.** PostgreSQL 19 preserves the conversation, and verified OpenSandbox snapshots restore the checkout, including uncommitted edits.
- **Share a work board.** Add work to a repository backlog and claim a card to start the agent. Teammates can follow its progress, verification result and pull request.
- **Run tasks in parallel.** Each task starts from a pinned commit in its own sandbox. You choose how many tasks can run at once.
- **Use project instructions and skills.** The agent reads directory-specific `AGENTS.md` files and discovers skills in `.pi/skills/` and `.agents/skills/`.
- **Steer a running task.** Reopen its URL to follow the transcript or send a new instruction. Work continues when you close the browser.
- **Respond to review and CI.** Authorized PR comments and failed runs from eligible GitHub Actions workflows can resume the same conversation and produce a new tested commit on the same PR. A human decides when to merge.
- **Choose a model per task.** MiniMax M3 is the default. You can select another model from your configured Pi AI providers.

![The Node.js control plane runs Pi, calls MiniMax M3, stores task history in PostgreSQL, and edits an isolated OpenSandbox checkout. It publishes tested commits to GitHub, where review and CI feedback can resume the task.](docs/system-overview.svg)

For details on checkpoint recovery and how the tested commit reaches the pull request, see the [architecture guide](docs/architecture.md).

## Run on one Docker host

Start in the repository root on a Linux host with Node.js 24, Git, Make, Docker Engine, and Docker Compose with inline config support.

1. **Build the workspace image.** The last line prints the `WORKSPACE_IMAGE=sha256:…` setting for the next step.

   ```sh
   npm ci
   make workspace-image
   ```

2. **Configure credentials and repository access.**
   - If `.env` is missing, copy [.env.example](.env.example) to `.env` and run `chmod 600 .env`. Replace the `WORKSPACE_IMAGE` line with the build output. Set the MiniMax API key and separate credentials for PostgreSQL, OpenSandbox, and the operator.
   - Set `HARNESS_CONFIG_PATH` to a private copy of the [repository configuration](config/harness.example.json). Fill in your repository, base branch, verification command, eligible CI workflows, and allowed users.
3. **Connect the GitHub App.** Install the app on your repository and put its installation ID in the repository configuration. Fill in the GitHub App settings in `.env`. In GitHub, use the same webhook secret and set the URL to `https://YOUR_HOST/hooks/github`. [App permissions and events](config/github-app.example.yml)
4. **Start the service.** Run `make up` and wait for it to finish. Use the same command on later starts.

<details>
<summary>Host networking, workspace tools, and provider settings</summary>

- **Networking.** Compose binds to loopback by default and reserves `172.31.247.0/24` for sandbox traffic. For GitHub webhooks, set `HARNESS_PUBLIC_HOST` and `HARNESS_BIND_ADDRESS` so GitHub can reach the HTTPS endpoint. Run one OpenSandbox lifecycle server per Docker daemon.
- **Workspace tools.** The image includes Git, Python, Node, and the pinned Pi Env daemon. To add tools, edit the [workspace Dockerfile](images/workspace/Dockerfile), rerun `make workspace-image`, and update `WORKSPACE_IMAGE`. If a task downloads dependencies, allow the required hosts in `dependencyHosts`.
- **Credentials.** Set `GITHUB_APP_ID`, `GITHUB_APP_KEY_PATH`, and `GITHUB_WEBHOOK_SECRET` in `.env`. The app runs as UID 1000 and needs read access to the signing key. Keep the key and private configuration outside version control. Use `CONTROLLER_ENV_FILE` for additional model providers.

</details>

## Use the factory

Open **Factory** at `/factory` in the web UI. Select **New work item**, choose a repository, and enter a title and instruction. Anyone with access to that repository can read the card. **Claim and run** queues a task under your account using the configured default model.

Open the task to review its verification result and PR. The conversation shows the agent’s replies and lets you expand tool activity or send a follow-up. As the claimant, you can open the task, read the transcript, and send a follow-up to the same conversation. Use **My tasks** to find your runs, including tasks you started privately.

To use the same board from a terminal, run the following from a harness checkout with Node.js 24 and dependencies installed (`npm ci`). Sign in with your harness account when prompted.

```sh
HARNESS_URL=https://agent.example.com npm run tui
```

The client defaults to `https://localhost`. If your service uses a private certificate authority, point `NODE_EXTRA_CA_CERTS` at its trusted PEM certificate. Use the arrow keys and Enter to select an item, Esc to go back, and Ctrl-C to exit. The service keeps running your task after you disconnect.

## Verify the installation

Open the configured HTTPS address (`https://localhost` by default on the Docker host) and sign in. Under **New task**, the **Repository** list should show a repository your user can access.

For an end-to-end check, select a test repository, enter a small change, and click **Create task**. Follow the transcript. When the agent makes a change and the configured check passes, the task page should show the verification result and a link to the GitHub pull request.

If a task stops, see [task recovery](docs/operations.md#recover-a-task). For a host replacement, see [backup and restore](docs/operations.md#back-up-and-restore).

<details>
<summary>Developer and integration tests</summary>

| Command | What it checks |
|---|---|
| `npm run typecheck` | TypeScript compatibility with the pinned Pi and OpenSandbox packages. |
| `npm test` | Storage, task control, recovery, GitHub, and browser behavior. Set `DATABASE_URL` to a disposable PostgreSQL 19 database. Browser tests need Chrome or Chromium (`CHROME_BIN`). An exported `MINIMAX_API_KEY` also enables the live model test. |
| `npm run test:opensandbox` | Sandbox isolation, Pi Env conformance, and native snapshot recovery on Docker. |
| `npm run test:opensandbox -- test/integration/native-task.test.ts` | Two tasks across native restores, with real Git bundles and simulated model and GitHub responses. Also requires the disposable database. |
| `npm run test:compose` | Installation and restore on disposable Docker engines. Requires support for privileged nested engines. |
| `npm run test:github:live` | **Creates a real branch and pull request** in the designated test repository. |
| `npm run test:minimax` | A live MiniMax coding turn and token usage when `MINIMAX_API_KEY` is set. |

For the live GitHub test, set `GITHUB_TEST_REPOSITORY`, `GITHUB_TEST_INSTALLATION_ID`, `GITHUB_APP_ID`, and `GITHUB_APP_KEY_FILE`. Set `GITHUB_TEST_BASE` if the base branch differs from `main`.

</details>

## Submit through the API

Replace the host and repository with yours. Curl prompts for the operator password.

```sh
curl --user operator --json '{"repository":"example/repository","instruction":"Add a test for an empty input."}' \
  -H 'X-Requested-With: cloud-agent-harness' \
  -H 'Idempotency-Key: empty-input-test-1' \
  https://agent.example.com/api/tasks
```

`202 Accepted` includes the task URL. If you retry the same submission, reuse its idempotency key and payload. [Task API guide](docs/api.md)

## Try the trusted local runner

Use the CLI to run one task against a trusted local repository. It starts from the repository’s current commit and works in a private checkout on your machine.

- Install Node.js 24, Git, and `lsof`, then run `npm ci` in the harness repository.
- Point `DATABASE_URL` at a separate PostgreSQL 19 development database and `HARNESS_DATA_DIR` at a development data directory. For a local-only installation, set `POSTGRES_PASSWORD` in `.env` and start PostgreSQL with `docker compose up -d --wait postgres`.
- Export `MINIMAX_API_KEY`, or set `HARNESS_MODEL` and export that provider’s credentials. Set `HARNESS_VERIFY` to the command that checks your target repository.

This example uses `npm test` to verify the change.

```sh
export HARNESS_VERIFY='npm test'
npm run local -- run /absolute/path/to/trusted-repository 'Handle an empty input'
```

The runner prints the task ID. Use it for either follow-up command.

| To | Run |
|---|---|
| Resume an interrupted task | `npm run local -- resume TASK_ID` |
| Restore the verified checkpoint into a new directory | `npm run local -- restore TASK_ID /absolute/path/to/new-checkout` |
