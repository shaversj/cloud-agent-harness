CREATE SCHEMA IF NOT EXISTS app;

CREATE TABLE app.tasks (
  id uuid PRIMARY KEY,
  owner_name text NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  repository text NOT NULL,
  model text NOT NULL,
  base_sha text NOT NULL,
  branch text NOT NULL UNIQUE,
  phase text NOT NULL DEFAULT 'queued' CHECK (phase IN
    ('queued','preparing','running','publishing','waiting','completed','attention','cancelling','cancelled')),
  generation integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  deadline timestamptz NOT NULL,
  ttl_ms integer NOT NULL CHECK(ttl_ms > 0),
  ci_remaining integer NOT NULL CHECK (ci_remaining >= 0),
  checkpoint jsonb,
  workspace jsonb,
  verification jsonb,
  pr_number integer,
  pr_url text,
  published_sha text,
  reason text,
  reason_operation text,
  UNIQUE(owner_name,request_key)
);
CREATE TABLE app.inputs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES app.tasks,
  request_id text NOT NULL,
  body text NOT NULL,
  kind text NOT NULL,
  delivered boolean NOT NULL DEFAULT false,
  UNIQUE(task_id,request_id)
);
CREATE INDEX inputs_pending ON app.inputs(task_id,id) WHERE NOT delivered;
CREATE TABLE app.operations (
  task_id uuid NOT NULL REFERENCES app.tasks,
  operation_id text NOT NULL,
  generation integer NOT NULL,
  kind text NOT NULL,
  data jsonb NOT NULL,
  settled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(task_id,operation_id)
);
CREATE TABLE app.webhook_receipts (
  delivery text PRIMARY KEY,
  event text NOT NULL,
  payload jsonb NOT NULL,
  processed boolean NOT NULL DEFAULT false,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0
);
CREATE TABLE app.sessions (
  sandbox_id text PRIMARY KEY,
  pipe_id text
);
