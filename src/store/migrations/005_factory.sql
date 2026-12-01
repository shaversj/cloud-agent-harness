CREATE TABLE app.work_items (
  id uuid PRIMARY KEY,
  repository text NOT NULL,
  title text NOT NULL,
  instruction text NOT NULL,
  created_by text NOT NULL,
  request_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  task_id uuid UNIQUE REFERENCES app.tasks(id),
  UNIQUE (created_by, request_key)
);
CREATE INDEX work_items_repository_created ON app.work_items(repository, created_at DESC);
