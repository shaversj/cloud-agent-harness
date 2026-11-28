CREATE SCHEMA pi;

CREATE TABLE pi.tasks (
  task_id text PRIMARY KEY,
  last_id bigint NOT NULL DEFAULT 1 CHECK (last_id BETWEEN 1 AND 9007199254740991)
);

CREATE TABLE pi.commits (
  task_id text NOT NULL REFERENCES pi.tasks (task_id),
  seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  -- Keep JSON escapes verbatim. Pi permits JS strings with lone surrogates and NUL.
  writes text NOT NULL,
  PRIMARY KEY (task_id, seq)
);
