ALTER TABLE app.webhook_receipts ADD COLUMN semantic_key text;
CREATE INDEX webhook_by_event ON app.webhook_receipts (semantic_key) WHERE semantic_key IS NOT NULL;
CREATE INDEX webhook_pending ON app.webhook_receipts (available_at) WHERE NOT processed;
ALTER TABLE app.tasks ADD COLUMN next_pr_check_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX tasks_due_pr_check ON app.tasks (next_pr_check_at) WHERE pr_number IS NOT NULL AND phase <> 'completed';
