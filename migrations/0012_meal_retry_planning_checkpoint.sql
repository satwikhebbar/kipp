ALTER TABLE meal_plan_retry ADD COLUMN planning_started INTEGER NOT NULL DEFAULT 1
  CHECK (planning_started IN (0, 1));
