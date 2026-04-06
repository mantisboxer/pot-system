const express = require("express");
const { query } = require("./db");
const { validateEvent } = require("./validate");

const app = express();
app.use(express.json({ limit: "50mb" }));

// --------------------------------------------------
// Request logging
// --------------------------------------------------
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    console.log(`${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// ==================================================
// POT EVENTS (UNCHANGED)
// ==================================================
async function insertEvent(evt) {
  const sql = `
    INSERT INTO pot_events (
      event_type, lpn, location, mo, part,
      event_time, device_type, reported_by,
      idempotency_key, event_payload
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
    ON CONFLICT (idempotency_key)
    DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
    RETURNING *;
  `;
  const params = [
    evt.event_type,
    evt.lpn,
    evt.location ?? null,
    evt.mo ?? null,
    evt.part ?? null,
    evt.event_time,
    evt.device_type,
    evt.reported_by ?? null,
    evt.idempotency_key,
    JSON.stringify(evt.event_payload || {})
  ];
  const result = await query(sql, params);
  return result.rows[0];
}

// --- derived state projection (unchanged) ---
async function getPotState(lpn) {
  const sql = `
    WITH ev AS (
      SELECT * FROM pot_events
      WHERE lpn = $1
      ORDER BY ingest_time ASC
    ),
    latest AS (
      SELECT * FROM ev ORDER BY ingest_time DESC LIMIT 1
    ),
    reg AS (
      SELECT mo, location AS reg_location
      FROM ev WHERE event_type='REGISTER' LIMIT 1
    ),
    qty AS (
      SELECT
        (SELECT (event_payload->>'initial_qty')::int
         FROM ev WHERE event_type='PROGRESS' AND (event_payload ? 'initial_qty')
         LIMIT 1) AS initial_qty,
        COALESCE(SUM(CASE WHEN event_type='PROGRESS'
          THEN COALESCE((event_payload->>'delta_qty')::int,0) ELSE 0 END),0) AS completed_qty,
        COALESCE(SUM(CASE WHEN event_type='PROGRESS'
          THEN COALESCE((event_payload->>'scrap_qty')::int,0) ELSE 0 END),0) AS scrap_qty,
        BOOL_OR(event_type='COMPLETE') AS is_complete
      FROM ev
    ),
    flags AS (
      SELECT
        EXISTS(SELECT 1 FROM ev WHERE event_type='REGISTER') AS registered,
        EXISTS(SELECT 1 FROM ev WHERE event_type='PROGRESS') AS has_progress,
        (SELECT event_type FROM latest) AS last_event_type,
        (SELECT location FROM latest) AS last_location,
        (SELECT ingest_time FROM latest) AS last_ingest_time
    )
    SELECT
      $1::text AS lpn,
      flags.registered,
      reg.mo,
      COALESCE(flags.last_location, reg.reg_location) AS current_location,
      flags.last_event_type,
      flags.last_ingest_time,
      qty.initial_qty,
      qty.completed_qty,
      qty.scrap_qty,
      CASE
        WHEN qty.is_complete THEN 'COMPLETED'
        WHEN flags.last_event_type = 'BLOCK' THEN 'BLOCKED'
        WHEN flags.has_progress OR qty.initial_qty IS NOT NULL THEN 'IN_PROGRESS'
        ELSE 'NOT_STARTED'
      END AS work_status
    FROM flags, qty
    LEFT JOIN reg ON true;
  `;
  const r = await query(sql, [lpn]);
  return r.rows[0] ?? null;
}

// --- enforcement rules (unchanged) ---
async function enforceRules(evt) {
  const state = await getPotState(evt.lpn);
  if (!state || !state.registered) {
    if (evt.event_type !== "REGISTER") {
      throw new Error("Pot is not registered yet; only REGISTER is allowed");
    }
    return;
  }
  if (state.work_status === "COMPLETED" && evt.event_type !== "REGISTER") {
    throw new Error("Pot is completed; no further events allowed");
  }
}

// POST events
app.post("/events", async (req, res) => {
  try {
    const evt = validateEvent(req.body);
    if (evt.event_type === "REGISTER") {
      const existing = await query(
        `SELECT 1 FROM pot_events WHERE lpn=$1 AND event_type='REGISTER' LIMIT 1`,
        [evt.lpn]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: "LPN already registered" });
      }
    }
    await enforceRules(evt);
    const row = await insertEvent(evt);
    res.json(row);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================================================
// WIP ENRICHMENT (UNCHANGED)
// ==================================================
app.post("/enrichment/mo", async (req, res) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: "rows[] required" });
  }

  const sql = `
    INSERT INTO mo_enrichment (
      order_number, op_number,
      item_number, description, priority, priority_class,
      mo_status, reporting_code, area, loc, loc_desc,
      source_file, source_row, source_modified_time
    )
    VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14
    )
    ON CONFLICT (order_number, op_number) DO UPDATE SET
      item_number = EXCLUDED.item_number,
      description = EXCLUDED.description,
      priority = EXCLUDED.priority,
      priority_class = EXCLUDED.priority_class,
      mo_status = EXCLUDED.mo_status,
      reporting_code = EXCLUDED.reporting_code,
      area = EXCLUDED.area,
      loc = EXCLUDED.loc,
      loc_desc = EXCLUDED.loc_desc,
      source_file = EXCLUDED.source_file,
      source_row = EXCLUDED.source_row,
      source_modified_time = EXCLUDED.source_modified_time,
      ingested_time = now();
  `;

  for (const r of rows) {
    await query(sql, [
      r.order_number,
      r.op_number,
      r.item_number,
      r.description,
      r.priority,
      r.priority_class,
      r.mo_status,
      r.reporting_code,
      r.area,
      r.loc,
      r.loc_desc,
      r.source_file,
      r.source_row,
      r.source_modified_time
    ]);
  }

  res.json({ upserted: rows.length });
});

app.post("/enrichment/mo/cleanup", async (_req, res) => {
  const retentionDays = Number(process.env.MO_ENRICHMENT_RETENTION_DAYS || 5);
  const result = await query(
    `DELETE FROM mo_enrichment
     WHERE ingested_time < now() - ($1 || ' days')::interval`,
    [retentionDays.toString()]
  );
  res.json({ rows_deleted: result.rowCount });
});

// ==================================================
// PRIORITY INGEST (RICH, NATURAL KEY)
// ==================================================
app.post("/ref/priority/ingest", async (req, res) => {
  const { meta = {}, rows } = req.body;

  if (!meta.source_file || !meta.source_modified_time) {
    return res.status(400).json({ error: "meta.source_file and meta.source_modified_time required" });
  }
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: "rows[] required" });
  }

  const sql = `
    INSERT INTO priority_items (
      sku, priority_seq,
      source_file, source_modified_time,
      source_row, sheet_name, skiprows
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (sku, source_file, source_modified_time)
    DO UPDATE SET
      priority_seq = EXCLUDED.priority_seq,
      source_row = EXCLUDED.source_row,
      sheet_name = EXCLUDED.sheet_name,
      skiprows = EXCLUDED.skiprows,
      ingested_at = now();
  `;

  let count = 0;
  for (const r of rows) {
    const sku = String(r.sku || "").trim();
    const seq = Number(r.priority_seq);
    if (!sku || !Number.isInteger(seq)) continue;

    await query(sql, [
      sku,
      seq,
      meta.source_file,
      meta.source_modified_time,
      r.source_row ?? null,
      meta.sheet_name ?? null,
      meta.skiprows ?? null
    ]);
    count++;
  }

  res.json({ upserted: count });
});

// ==================================================
// BOM INGEST (RICH, NATURAL KEY)
// ==================================================
app.post("/ref/bom/ingest", async (req, res) => {
  const { meta = {}, edges } = req.body;

  if (!meta.source_file || !meta.source_modified_time) {
    return res.status(400).json({ error: "meta.source_file and meta.source_modified_time required" });
  }
  if (!Array.isArray(edges)) {
    return res.status(400).json({ error: "edges[] required" });
  }

  const sql = `
    INSERT INTO bom_edges (
      top_parent_sku,
      parent_sku,
      component_sku,
      bom_level,
      op_seq,
      routing_step,
      units_per_hour,
      pieces_per,
      lot_size_qty,
      pre,
      post,
      mfg_hours,
      queue_hours,
      source_row,
      sheet_name,
      skiprows,
      source_file,
      source_modified_time
    )
    VALUES (
      $1,$2,$3,$4,$5,$6,
      $7,$8,$9,$10,$11,$12,$13,
      $14,$15,$16,$17,$18
    )
    ON CONFLICT (parent_sku, component_sku, source_file, source_modified_time)
    DO UPDATE SET
      bom_level = EXCLUDED.bom_level,
      op_seq = EXCLUDED.op_seq,
      routing_step = EXCLUDED.routing_step,
      units_per_hour = EXCLUDED.units_per_hour,
      pieces_per = EXCLUDED.pieces_per,
      lot_size_qty = EXCLUDED.lot_size_qty,
      pre = EXCLUDED.pre,
      post = EXCLUDED.post,
      mfg_hours = EXCLUDED.mfg_hours,
      queue_hours = EXCLUDED.queue_hours,
      source_row = EXCLUDED.source_row,
      sheet_name = EXCLUDED.sheet_name,
      skiprows = EXCLUDED.skiprows,
      ingested_at = now();
  `;

  let count = 0;
  for (const e of edges) {
    const parent = String(e.parent_sku || "").trim();
    const comp = String(e.component_sku || "").trim();
    if (!parent || !comp) continue;

    await query(sql, [
      e.top_parent_sku ?? null,
      parent,
      comp,
      e.bom_level ?? null,
      e.op_seq ?? null,
      e.routing_step ?? null,
      e.units_per_hour ?? null,
      e.pieces_per ?? null,
      e.lot_size_qty ?? null,
      e.pre ?? null,
      e.post ?? null,
      e.mfg_hours ?? null,
      e.queue_hours ?? null,
      e.source_row ?? null,
      meta.sheet_name ?? null,
      meta.skiprows ?? null,
      meta.source_file,
      meta.source_modified_time
    ]);
    count++;
  }

  res.json({ upserted: count });
});

// ==================================================

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API listening on :${port}`));