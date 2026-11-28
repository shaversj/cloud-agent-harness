# Harness operations

## Recover a task

Open the existing task in the UI or fetch `GET /api/tasks/{id}`. Check `phase`, `reason`, `operationId` and the selected checkpoint digest. After a controller restart, the scheduler reconciles interrupted work automatically. A fresh connection to the task’s event stream shows its current state. [Task API and recovery requests](api.md#recover-or-cancel)

| What you see | What to do |
|---|---|
| `waiting` with an open PR | Open the PR for review. The task has released its execution slot. A message or eligible GitHub feedback can start the next turn. |
| `attention` after a failed verification, with no operation ID | Read the command, exit code and output under `verification`. Send a corrective instruction to continue in the same task. |
| `attention` or `cancelled` with an operation ID | Inspect the interrupted operation. For a shell command, check any external system it touched. Once you know the outcome, resume with the exact `operationId` and a `disposition` describing what happened. |
| Publication stopped after the GitHub branch changed | Compare the task branch and PR head on GitHub with `verification.commit` and `publishedSha`. Resolve the unexpected change with the repository owner before resuming. |
| `cancelling` persists | Keep watching the task. If OpenSandbox received a create request, cleanup waits until it can find and remove the sandbox or confirm its absence after the lease expires. Check lifecycle service health if this persists. |

For a service-level problem, run these from the Compose project directory. The `app` logs show scheduler and ownership failures. The `lifecycle` logs cover sandbox creation, snapshots and removal.

```sh
docker compose ps
docker compose logs --tail=100 app lifecycle
```

## Back up and restore

A remote task needs both its PostgreSQL conversation and its selected workspace snapshot. The maintenance script exports the database, OpenSandbox metadata, controller data volume and ready snapshot images together. Run it from the Compose project directory. [Backup script](../test/integration/backup.sh)

### Back up the source host

1. Schedule a maintenance window, pause new submissions, let active tasks and sandbox cleanup finish, and stop any local runner using the same database. If a task is waiting for review, record its ID, latest conversation entry, checkpoint digest and published head for the restore check.
2. Keep the deployment configuration, credentials and pinned app and workload images available separately. Back up Caddy’s TLS volume separately if you need to preserve certificates. If the database references local CLI checkpoints, make their archives available at `archives/<digest>` in the controller data volume before backup.
3. Leave PostgreSQL running. Stop the app and lifecycle service, then export to a **new directory**. The script checks for live workloads, unresolved snapshots and missing selected checkpoints.

```sh
docker compose stop app lifecycle
sh test/integration/backup.sh backup /absolute/path/to/new-backup
```

Keep a copy of the successful backup off the Docker host. For a routine backup, bring the source back with `docker compose up -d --wait`. If you are moving service to a replacement host, leave the source controller stopped during cutover.

### Restore on the destination host

Use the same image architecture, pinned images, deployment configuration and credentials. The destination needs a fresh harness database, empty lifecycle and controller volumes, and no existing snapshot tags with the backed-up IDs. Copy the complete backup directory to the destination.

```sh
docker compose up -d --wait postgres
docker compose create --no-build app
sh test/integration/backup.sh restore /absolute/path/to/backup
```

The restore script verifies checksums before loading images, volumes and the database. If a restore fails partway through, resolve the reported error and retry against a fresh destination. After it succeeds, run `docker compose up -d --wait`. Sign in and open the task list. If you recorded a task before backup, compare its latest conversation entry, checkpoint digest and published head with the source. [Compose restore test](../test/integration/compose.test.ts)
