const express = require("express");
const { query } = require("./db");
const { validateEvent } = require("./validate");

const app = express();
app.use(express.json({ limit: "10mb" }));

// request log (helps debugging)
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    console.log(`${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

app.get("/healthz", (_req, res) => res.json({ ok: true }));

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

// --- projection: compute derived state (server-time gospel via ingest_time) ---
async function getPotState(lpn) {
  const sql = `
    WITH ev AS (
      SELECT *
      FROM pot_events
      WHERE lpn = $1
      ORDER BY ingest_time ASC
    ),
    latest AS (
      SELECT *
      FROM ev
      ORDER BY ingest_time DESC
      LIMIT 1
    ),
    reg AS (
      SELECT mo, location AS reg_location
      FROM ev
      WHERE event_type='REGISTER'
      LIMIT 1
    ),
    qty AS (
      SELECT
        (SELECT (event_payload->>'initial_qty')::int
         FROM ev
         WHERE event_type='PROGRESS' AND (event_payload ? 'initial_qty')
         LIMIT 1) AS initial_qty,
        COALESCE(SUM(CASE WHEN event_type='PROGRESS'
                          THEN COALESCE((event_payload->>'delta_qty')::int,0)
                          ELSE 0 END),0) AS completed_qty,
        COALESCE(SUM(CASE WHEN event_type='PROGRESS'
                          THEN COALESCE((event_payload->>'scrap_qty')::int,0)
                          ELSE 0 END),0) AS scrap_qty,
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
      END AS work_status,

      CASE
        WHEN qty.initial_qty IS NULL OR qty.initial_qty <= 0 THEN NULL
        ELSE qty.initial_qty - (qty.completed_qty + qty.scrap_qty)
      END AS remaining_qty,

      CASE
        WHEN qty.initial_qty IS NULL OR qty.initial_qty <= 0 THEN false
        ELSE (qty.completed_qty + qty.scrap_qty) >= qty.initial_qty
      END AS should_prompt_complete

    FROM flags, qty
    LEFT JOIN reg ON true;
  `;

  const r = await query(sql, [lpn]);
  if (r.rows.length === 0) return null;
  return r.rows[0];
}

// --- enforcement of transition rules ---
async function enforceRules(evt) {
  const state = await getPotState(evt.lpn);

  // If nothing exists yet, only REGISTER is allowed
  if (!state || !state.registered) {
    if (evt.event_type !== "REGISTER") {
      throw new Error("Pot is not registered yet; only REGISTER is allowed");
    }
    return;
  }

  // Terminal: no events after COMPLETE
  if (state.work_status === "COMPLETED" && evt.event_type !== "REGISTER") {
    throw new Error("Pot is completed; no further events allowed");
  }

  // Block only after start and only if not already blocked
  if (evt.event_type === "BLOCK") {
    if (state.work_status === "NOT_STARTED") {
      throw new Error("Cannot BLOCK before work has started");
    }
    if (state.work_status === "BLOCKED") {
      throw new Error("Already BLOCKED (resume via PROGRESS)");
    }
  }

  // Progress is allowed after start; auto-start and auto-resume are DERIVED
  if (evt.event_type === "PROGRESS") {
    // allowed in NOT_STARTED / IN_PROGRESS / BLOCKED; disallowed after completed handled above
  }

  // COMPLETE allowed anytime (but not twice)
  if (evt.event_type === "COMPLETE") {
    // state.work_status === COMPLETED is already blocked above
  }

  // LOCATION_SET optional restriction: not allowed after COMPLETE handled above
}

// POST events (ingestion)
app.post("/events", async (req, res) => {
  try {
    const evt = validateEvent(req.body);

    // block re-registering (MO reassignment not allowed)
    if (evt.event_type === "REGISTER") {
      const existing = await query(
        `SELECT 1 FROM pot_events WHERE lpn=$1 AND event_type='REGISTER' LIMIT 1`,
        [evt.lpn]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: "LPN already registered; MO reassignment is not allowed" });
      }
    }

    await enforceRules(evt);

    const row = await insertEvent(evt);
    res.status(200).json(row);
  } catch (err) {
    console.error("[/events] ERROR:", err.message, req.body);
    res.status(400).json({ error: err.message });
  }
});

// full history
app.get("/lpns/:lpn/events", async (req, res) => {
  const { lpn } = req.params;
  const r = await query(
    `SELECT * FROM pot_events WHERE lpn=$1 ORDER BY ingest_time ASC`,
    [lpn]
  );
  res.json({ lpn, events: r.rows });
});

// derived state projection
app.get("/lpns/:lpn/state", async (req, res) => {
  const { lpn } = req.params;
  const state = await getPotState(lpn);
  if (!state || !state.registered) return res.status(404).json({ registered: false });
  res.json(state);
});

app.post("/enrichment/mo", async (req, res) => {
  try {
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
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/enrichment/mo/cleanup", async (req, res) => {
  try {
    const retentionDays = Number(process.env.MO_ENRICHMENT_RETENTION_DAYS || 5);

    const sql = `
      DELETE FROM mo_enrichment
      WHERE ingested_time < now() - ($1 || ' days')::interval
    `;

    const result = await query(sql, [retentionDays.toString()]);

    res.json({
      retention_days: retentionDays,
      rows_deleted: result.rowCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API listening on :${port}`));