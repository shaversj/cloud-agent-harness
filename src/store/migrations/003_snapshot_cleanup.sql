CREATE TABLE app.retired_snapshots (
  reference text PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES app.tasks,
  retry_after timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0
);
CREATE TABLE app.cleanup_failures (
  task_id uuid PRIMARY KEY REFERENCES app.tasks,
  retry_after timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  message text NOT NULL
);
