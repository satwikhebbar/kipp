CREATE TABLE meal_plan_retry (
  chat_id TEXT PRIMARY KEY,
  generation_id TEXT NOT NULL,
  invoked_at_ms INTEGER NOT NULL,
  update_order INTEGER NOT NULL,
  admission_write_id TEXT NOT NULL,
  token TEXT,
  owner_id TEXT,
  expires_at TEXT,
  forget_at TEXT,
  week_end TEXT,
  retry_workflow_id TEXT,
  state TEXT CHECK (state IN (
    'offered', 'pending', 'used', 'week-closed', 'expired', 'timezone-changed', 'invalid-schedule', 'start-failed'
  )),
  request_json TEXT
);

CREATE INDEX meal_plan_retry_expiry ON meal_plan_retry(expires_at) WHERE request_json IS NOT NULL;
CREATE INDEX meal_plan_retry_forget ON meal_plan_retry(forget_at) WHERE token IS NOT NULL;
