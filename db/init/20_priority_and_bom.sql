-- Priority runs (each uploaded xlsx = one run)
CREATE TABLE IF NOT EXISTS priority_runs (
  id bigserial PRIMARY KEY,
  source_file text NOT NULL,
  source_modified_time timestamptz NOT NULL,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  -- optional: parse from filename or provide explicitly later
  effective_date date NULL
);

-- prevent duplicate runs if same file is ingested twice before archive
CREATE UNIQUE INDEX IF NOT EXISTS ux_priority_runs_file_mtime
  ON priority_runs (source_file, source_modified_time);

CREATE TABLE IF NOT EXISTS priority_items (
  run_id bigint NOT NULL REFERENCES priority_runs(id) ON DELETE CASCADE,
  sku text NOT NULL,
  priority_seq int NOT NULL,
  PRIMARY KEY (run_id, sku)
);

CREATE INDEX IF NOT EXISTS ix_priority_items_sku
  ON priority_items (sku);


-- BOM runs (each uploaded xlsb = one run)
CREATE TABLE IF NOT EXISTS bom_runs (
  id bigserial PRIMARY KEY,
  source_file text NOT NULL,
  source_modified_time timestamptz NOT NULL,
  sheet_name text NULL,
  ingested_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_bom_runs_file_mtime
  ON bom_runs (source_file, source_modified_time);

CREATE TABLE IF NOT EXISTS bom_edges (
  run_id bigint NOT NULL REFERENCES bom_runs(id) ON DELETE CASCADE,
  parent_sku text NOT NULL,
  component_sku text NOT NULL,
  qty numeric NULL,
  PRIMARY KEY (run_id, parent_sku, component_sku)
);

CREATE INDEX IF NOT EXISTS ix_bom_edges_parent
  ON bom_edges (run_id, parent_sku);

CREATE INDEX IF NOT EXISTS ix_bom_edges_component
  ON bom_edges (run_id, component_sku);