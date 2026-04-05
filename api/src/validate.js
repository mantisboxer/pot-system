const { z } = require("zod");

// ---------- Format rules ----------
const LPN_RE = /^\d{7}$/;
const MO_RE = /^\d{10}$/;
const LOCATION_RE = /-/;

// ---------- Allowed event types ----------
const EventType = z.enum(["REGISTER", "LOCATION_SET", "PROGRESS", "BLOCK", "COMPLETE"]);

// ---------- Base schema ----------
const baseSchema = z.object({
  event_type: EventType,
  event_time: z.string().datetime(),

  lpn: z.string().min(1),

  location: z.string().optional().nullable(),
  mo: z.string().optional().nullable(),
  part: z.string().optional().nullable(),

  device_type: z.string().min(1),
  reported_by: z.string().optional().nullable(),
  idempotency_key: z.string().min(1),

  event_payload: z.record(z.any()).optional()
}).strict();

// ---------- Logging helper ----------
function logFail(message, input, details) {
  const safe = (() => { try { return JSON.stringify(input); } catch { return "[unserializable]"; } })();
  console.error("[validateEvent] FAILED:", message);
  if (details) console.error("[validateEvent] DETAILS:", details);
  console.error("[validateEvent] INPUT:", safe);
}

function asIntInRange(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be integer ${min}–${max}`);
  }
  return n;
}

// ---------- Main validator ----------
function validateEvent(input) {
  let parsed;
  try {
    parsed = baseSchema.parse(input);
  } catch (err) {
    logFail("Schema validation error", input, err?.issues || err?.message);
    throw new Error("Invalid event payload");
  }

  const payload = parsed.event_payload ?? {};

  // Format validation
  if (!LPN_RE.test(parsed.lpn)) {
    logFail("LPN must be exactly 7 digits", input);
    throw new Error("LPN must be exactly 7 digits");
  }

  if (parsed.location != null && parsed.location !== "") {
    if (!LOCATION_RE.test(parsed.location)) {
      logFail("Location must contain '-'", input);
      throw new Error("Location must contain '-'");
    }
  }

  if (parsed.mo != null && parsed.mo !== "") {
    if (!MO_RE.test(parsed.mo)) {
      logFail("MO must be exactly 10 digits", input);
      throw new Error("MO must be exactly 10 digits");
    }
  }

  // Event-specific rules
  if (parsed.event_type === "LOCATION_SET") {
    if (!parsed.location) {
      logFail("LOCATION_SET requires location", input);
      throw new Error("LOCATION_SET requires location");
    }
  }

  if (parsed.event_type === "REGISTER") {
    if (!parsed.mo) {
      logFail("REGISTER requires mo", input);
      throw new Error("REGISTER requires mo");
    }
    if (!parsed.location) {
      logFail("REGISTER requires location", input);
      throw new Error("REGISTER requires location");
    }
    // qty is NOT required on REGISTER (cycle count / weighing later)
  }

  if (parsed.event_type === "PROGRESS") {
    // We support two uses:
    //  - set initial_qty after registration: { initial_qty: X, delta_qty: 0 }
    //  - normal work increment: { delta_qty: X }
    const hasInitial = payload.initial_qty != null;
    const hasDelta = payload.delta_qty != null;

    if (!hasInitial && !hasDelta) {
      logFail("PROGRESS requires event_payload.delta_qty and/or initial_qty", input);
      throw new Error("PROGRESS requires event_payload.delta_qty and/or initial_qty");
    }

    if (hasInitial) {
      payload.initial_qty = asIntInRange(payload.initial_qty, 0, 99999, "initial_qty");
    }

    if (hasDelta) {
      payload.delta_qty = asIntInRange(payload.delta_qty, 0, 99999, "delta_qty");
    } else {
      payload.delta_qty = 0;
    }

    if (payload.scrap_qty != null) {
      payload.scrap_qty = asIntInRange(payload.scrap_qty, 0, 99999, "scrap_qty");
    }
  }

  if (parsed.event_type === "BLOCK") {
    const reason = payload.reason;
    if (!reason || String(reason).trim() === "") {
      logFail("BLOCK requires event_payload.reason", input);
      throw new Error("BLOCK requires event_payload.reason");
    }
    payload.reason = String(reason).trim();
    if (payload.notes != null) payload.notes = String(payload.notes);
  }

  if (parsed.event_type === "COMPLETE") {
    // optional completion_reason
    if (payload.completion_reason != null) payload.completion_reason = String(payload.completion_reason);
  }

  // HARD RULE (you requested earlier): never allow MO reassignment in updates
  // We enforce by not having any update event that modifies mo; REGISTER is one-time elsewhere.

  return { ...parsed, event_payload: payload };
}

module.exports = { validateEvent };
