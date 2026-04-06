/**************************************************************
 * POT TRACKER – UI (DROP-IN)
 *
 * SCAN mode (guided):
 *   - Prompt: Scan Location → Scan MO# or Serial Number
 *   - LOC → context
 *   - LPN registered → LOCATION_SET
 *   - LPN new → scan MO → REGISTER (qty deferred)
 *
 * QC SCALE mode (route-based, guided):
 *   - /qc/north → location locked FOUNDRY-NORTH-QC
 *   - /qc/south → location locked FOUNDRY-SOUTH-QC
 *   - Strict order: LPN → MO → INITIAL QTY (1–6 digits)
 *   - CANCEL resets current QC operation
 *
 * UPDATE mode v2 (guided + panel):
 *   - Scan LPN → Scan badge → Scan machine location
 *   - If LPN not registered: Scan MO → Enter initial qty (then continue)
 *   - Panel: status dropdown + note + good qty + scrap qty + Done button
 *
 * Reliability:
 *   - IndexedDB outbox + retry-until-ack
 *   - History line updates in place: QUEUED → CONFIRMED / FAILED
 **************************************************************/



const API_BASE = "/api";

/** UUID generator that works on HTTP and HTTPS */
function makeUUID() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
  return (
    hex.slice(0, 8) + "-" +
    hex.slice(8, 12) + "-" +
    hex.slice(12, 16) + "-" +
    hex.slice(16, 20) + "-" +
    hex.slice(20)
  );
}

/* ========================== DOM ============================ */
const scanInput = document.getElementById("scan");
const activeLocEl = document.getElementById("activeLocation");

const statusBannerEl = document.getElementById("statusBanner");
const statusEl = document.getElementById("status");
const statusDetailEl = document.getElementById("statusDetail");

const historyEl = document.getElementById("history");

// registration info
const registerCard = document.getElementById("registerCard");
const regLpnEl = document.getElementById("regLpn");
const regStatusEl = document.getElementById("regStatus");

// UPDATE UI toggle (existing)
const updateToggle = document.getElementById("updateToggle");

// NEW UPDATE v2 panel (optional: if you add it to index.html)
const updatePanel = document.getElementById("updatePanel");
const updStatus = document.getElementById("updStatus");
const updNotes  = document.getElementById("updNotes");
const updGood   = document.getElementById("updGood");
const updScrap  = document.getElementById("updScrap");
const updDone   = document.getElementById("updDone");

// completion prompt (existing)
const completePrompt = document.getElementById("completePrompt");
const completePromptDetail = document.getElementById("completePromptDetail");
const completeYes = document.getElementById("completeYes");
const completeNo = document.getElementById("completeNo");

/* ========================= UI Helpers ====================== */
function nowTime() {
  const d = new Date();
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function setBanner(type, headline, detail = "") {
  if (statusBannerEl) {
    statusBannerEl.classList.remove("ok", "warn", "err");
    statusBannerEl.classList.add(type);
  }
  if (statusEl) statusEl.textContent = headline;
  if (statusDetailEl) statusDetailEl.textContent = detail;
}

function setScanPrompt(text) {
  if (scanInput) scanInput.placeholder = text;
}

function forceScanFocus() {
  setTimeout(() => scanInput?.focus({ preventScroll: true }), 0);
}

const history = [];
function renderHistory() {
  if (!historyEl) return;
  historyEl.innerHTML = "";
  for (const h of history) {
    const li = document.createElement("li");
    li.className = "histItem";

    const left = document.createElement("div");
    left.className = "histLeft";

    const main = document.createElement("div");
    main.className = "histMain";
    main.textContent = h.main;

    const sub = document.createElement("div");
    sub.className = "histSub";
    sub.textContent = `${h.t} • ${h.sub || ""}`.trim();

    left.appendChild(main);
    left.appendChild(sub);

    const badge = document.createElement("div");
    badge.className = `badge ${h.okType}`;
    badge.textContent = h.okType.toUpperCase();

    li.appendChild(left);
    li.appendChild(badge);
    historyEl.appendChild(li);
  }
}

function upsertHistoryLine(key, line) {
  const idx = history.findIndex(x => x.key === key);
  const entry = { ...line };
  if (idx >= 0) {
    history[idx] = { ...history[idx], ...entry, t: history[idx].t || entry.t || nowTime() };
  } else {
    entry.t = entry.t || nowTime();
    history.unshift(entry);
    while (history.length > 5) history.pop();
  }
  renderHistory();
}

function showCompletePrompt(state) {
  if (!completePrompt) return;
  completePrompt.style.display = "block";
  if (completePromptDetail) {
    const init = state.initial_qty ?? "n/a";
    const done = state.completed_qty ?? 0;
    const scrap = state.scrap_qty ?? 0;
    const rem = (state.remaining_qty === null || state.remaining_qty === undefined) ? "n/a" : state.remaining_qty;
    completePromptDetail.textContent = `Initial: ${init} | Completed: ${done} | Scrap: ${scrap} | Remaining: ${rem}`;
  }
}

function hideCompletePrompt() {
  if (!completePrompt) return;
  completePrompt.style.display = "none";
}

function stateSummary(s) {
  if (!s) return "";
  const rem = (s.remaining_qty === null || s.remaining_qty === undefined) ? "n/a" : s.remaining_qty;
  return `Status: ${s.work_status} | Init: ${s.initial_qty ?? "n/a"} | Done: ${s.completed_qty ?? 0} | Scrap: ${s.scrap_qty ?? 0} | Rem: ${rem}`;
}

/* ===================== IndexedDB Outbox ===================== */
const DB_NAME = "pot_tracker";
const DB_VERSION = 1;
const STORE = "pending_events";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "idempotency_key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(rec) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDel(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/* ========================= State =========================== */
let activeLocation = null;

// SCAN registration buffer
let reg = { active: false, lpn: null, mo: null };

// mode + update state
let mode = "SCAN"; // "SCAN" | "UPDATE" | "QC"
let updateLpn = null;
let lastState = null;

// UPDATE v2 state machine
let updStage = "NEED_LPN"; // NEED_LPN | NEED_BADGE | NEED_MACHINE | READY | NEED_INIT_MO | NEED_INIT_QTY
let updBadge = null;
let updInitMo = null; // for unregistered init path

// QC mode state
let qcMode = false;
let qcLocation = null;
let qcLpn = null;
let qcMo = null;

/* ====================== Scan Grammar ======================= */
function isLPN(v) { return /^\d{7}$/.test(v); }
function isMO(v) { return /^\d{10}$/.test(v); }
function isQty(v) { return /^\d{1,6}$/.test(v); }        // QC initial qty supports 6 digits
function isQtyUpdate(v) { return /^\d{1,5}$/.test(v); }  // update deltas remain 5 digits
function isLocation(v) { return v.includes("-"); }
function isCancel(v) { return v.trim().toUpperCase() === "CANCEL"; }

function classifyScan(raw) {
  const v = raw.trim();
  if (!v) return { type: "EMPTY" };
  if (isLPN(v)) return { type: "LPN", value: v };
  if (isMO(v)) return { type: "MO", value: v };
  if (isQty(v)) return { type: "QTY", value: Number(v) };
  if (isLocation(v)) return { type: "LOC", value: v };
  return { type: "UNKNOWN", value: v };
}

/* ========================== API ============================ */
async function apiGet(path) {
  const res = await fetch(`${API_BASE}${path}`);
  if (res.status === 404) return { _404: true };
  if (!res.ok) throw new Error(`GET ${path} failed`);
  return res.json();
}

async function apiPostEx(path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/* =================== Outbox + Retry ======================== */
async function enqueueAndSend(evt, historyKey, historyLineQueued) {
  const rec = {
    idempotency_key: evt.idempotency_key,
    event: evt,
    attempts: 0,
    lastAttempt: Date.now()
  };

  await idbPut(rec);
  upsertHistoryLine(historyKey, historyLineQueued);
  setBanner("warn", "QUEUED", historyLineQueued.sub || "Waiting for server confirmation…");
  trySend(rec).catch(() => {});
}

async function onConfirmed(evt) {
  if (mode === "UPDATE" && updateLpn && evt.lpn === updateLpn) {
    try {
      const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
      if (!st._404) {
        lastState = st;
        if (st.should_prompt_complete) {
          setBanner("warn", "Prompt", "Completed meets/exceeds initial — confirm completion?");
          showCompletePrompt(st);
        } else {
          hideCompletePrompt();
          setBanner("ok", "Updated", stateSummary(st));
        }
      }
    } catch {}
  }
}

async function trySend(rec) {
  rec.attempts += 1;
  rec.lastAttempt = Date.now();
  await idbPut(rec);

  const { ok, status, data } = await apiPostEx("/events", rec.event);

  if (ok || status === 409) {
    await idbDel(rec.idempotency_key);
    upsertHistoryLine(rec.idempotency_key, {
      key: rec.idempotency_key,
      okType: "ok",
      main: `${rec.event.event_type} ${rec.event.lpn}`,
      sub: status === 409 ? "Confirmed (duplicate safely ignored)" : "Confirmed by server"
    });
    setBanner("ok", "CONFIRMED", `${rec.event.event_type} ${rec.event.lpn}`);
    await onConfirmed(rec.event);
    return;
  }

  if (status >= 400 && status < 500) {
    await idbDel(rec.idempotency_key);
    upsertHistoryLine(rec.idempotency_key, {
      key: rec.idempotency_key,
      okType: "err",
      main: `${rec.event.event_type} ${rec.event.lpn}`,
      sub: `FAILED: ${data?.error || `HTTP ${status}`}`
    });
    setBanner("err", "FAILED", data?.error || `HTTP ${status}`);
    return;
  }

  await idbPut(rec);
  throw new Error("Queued (retrying)");
}

async function retryLoop() {
  const pending = await idbGetAll();
  for (const rec of pending) {
    try { await trySend(rec); } catch {}
  }
}

setInterval(retryLoop, 5000);
window.addEventListener("online", retryLoop);

/* ====================== Committers ========================= */
async function queueLocationSet(lpn) {
  if (!activeLocation) throw new Error("Scan a location first");

  const idk = makeUUID();
  const evt = {
    event_type: "LOCATION_SET",
    event_time: new Date().toISOString(),
    lpn,
    location: activeLocation,
    device_type: "WEB_SCANNER",
    idempotency_key: idk
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `LOCATION_SET ${lpn}`,
    sub: `Queued → ${activeLocation}`
  });
}

async function queueRegister(lpn, mo, deviceTypeOverride = null, locationOverride = null) {
  const loc = locationOverride ?? activeLocation;
  if (!loc) throw new Error("Scan a location first");

  const idk = makeUUID();
  const evt = {
    event_type: "REGISTER",
    event_time: new Date().toISOString(),
    lpn,
    mo,
    location: loc,
    device_type: deviceTypeOverride ?? "WEB_SCANNER",
    idempotency_key: idk,
    event_payload: {}
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `REGISTER ${lpn}`,
    sub: `Queued MO ${mo} @ ${loc}`
  });
}

async function queueProgress(lpn, payload, deviceTypeOverride = null, locationOverride = null) {
  const idk = makeUUID();
  const evt = {
    event_type: "PROGRESS",
    event_time: new Date().toISOString(),
    lpn,
    location: locationOverride ?? activeLocation ?? null,
    device_type: deviceTypeOverride ?? "WEB_SCANNER",
    idempotency_key: idk,
    event_payload: payload
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `PROGRESS ${lpn}`,
    sub: `Queued ${JSON.stringify(payload)}`
  });
}

async function queueBlock(lpn, reason, notes) {
  const idk = makeUUID();
  const evt = {
    event_type: "BLOCK",
    event_time: new Date().toISOString(),
    lpn,
    location: activeLocation ?? null,
    device_type: "WEB_SCANNER",
    idempotency_key: idk,
    event_payload: { reason, notes }
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `BLOCK ${lpn}`,
    sub: `${reason}${notes ? ` • ${notes}` : ""}`
  });
}

async function queueComplete(lpn) {
  const idk = makeUUID();
  const evt = {
    event_type: "COMPLETE",
    event_time: new Date().toISOString(),
    lpn,
    location: activeLocation ?? null,
    device_type: "WEB_SCANNER",
    idempotency_key: idk,
    event_payload: {}
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `COMPLETE ${lpn}`,
    sub: "Queued completion"
  });
}

/* ===================== Mode Switching ======================= */
function setMode(newMode) {
  mode = newMode;
  updateLpn = null;
  lastState = null;
  hideCompletePrompt();

  // reset scan buffers
  reg = { active: false, lpn: null, mo: null };

  // reset update v2 state
  updStage = "NEED_LPN";
  updBadge = null;
  updInitMo = null;
  if (updatePanel) updatePanel.style.display = "none";

  if (updateToggle) {
    updateToggle.textContent = mode === "UPDATE" ? "UPDATE MODE: ON" : "UPDATE MODE: OFF";
  }

  if (mode === "SCAN") {
    setBanner("ok", "SCAN MODE", "Scan Location → LPNs. New LPNs: scan MO.");
    setScanPrompt("Scan Location");
  } else if (mode === "UPDATE") {
    setBanner("warn", "UPDATE MODE", "Scan LPN → Badge → Machine Location → Done");
    setScanPrompt("Scan LPN");
  }
}

updateToggle?.addEventListener("click", () => {
  if (qcMode) return;
  setMode(mode === "SCAN" ? "UPDATE" : "SCAN");
  forceScanFocus();
});

completeNo?.addEventListener("click", () => {
  hideCompletePrompt();
  setBanner("ok", "Continuing", "Pot not completed yet");
  forceScanFocus();
});

completeYes?.addEventListener("click", async () => {
  if (!updateLpn) return;
  hideCompletePrompt();
  await queueComplete(updateLpn);
  setBanner("warn", "COMPLETE queued", updateLpn);
  forceScanFocus();
});

/* ===================== QC Mode Setup ======================= */
function qcReset(reason = "QC reset") {
  qcLpn = null;
  qcMo = null;
  setBanner("warn", "QC", reason);
  setScanPrompt("Scan Serial Number");
}


function initQcFromRoute() {
  const path = window.location.pathname.toLowerCase();

  // ✅ Treat ROOT as North Foundry QC
  if (path === "/" || path === "/qc/north") {
    qcMode = true;
    qcLocation = "FOUNDRY-NORTH-QC";
  }
  // ✅ Explicit South QC
  else if (path === "/qc/south") {
    qcMode = true;
    qcLocation = "FOUNDRY-SOUTH-QC";
  }
  // ✅ Explicit Scan mode
  else if (path === "/scan") {
    qcMode = false;
    return; // SCAN mode will initialize normally
  }

  if (qcMode) {
    mode = "QC";
    activeLocation = qcLocation;

    if (activeLocEl) activeLocEl.textContent = qcLocation;

    // Hide update toggle & scan-mode registration UI
    if (updateToggle) updateToggle.style.display = "none";
    if (registerCard) registerCard.style.display = "none";

    setBanner(
      "warn",
      "QC SCALE MODE",
      `Location locked: ${qcLocation} (LPN → MO → Qty, CANCEL to reset)`
    );
    setScanPrompt("Scan Serial Number");
  }
}

async function qcRegisterIfNeeded(lpn, mo) {
  const st = await apiGet(`/lpns/${encodeURIComponent(lpn)}/state`);
  if (!st._404 && st.registered) return;
  await queueRegister(lpn, mo, "QC_SCALE", qcLocation);
}

async function qcSubmitInitialQty(lpn, qty) {
  await queueProgress(lpn, { initial_qty: qty, delta_qty: 0, qc_scale: true }, "QC_SCALE", qcLocation);
}

/* ===================== UPDATE v2 Done ====================== */
if (updDone) {
  updDone.addEventListener("click", async () => {
    if (mode !== "UPDATE" || !updateLpn || updStage !== "READY") {
      setBanner("err", "Not ready", "Scan LPN → Badge → Machine Location first");
      setScanPrompt("Scan LPN");
      return;
    }

    const status = updStatus?.value || "Running";
    const notes  = (updNotes?.value || "").trim();

    const good = Number(updGood?.value || 0);
    const scrap = Number(updScrap?.value || 0);

    // Simple UI validation to match backend validator (0–99999)
    if (!Number.isInteger(good) || good < 0 || good > 99999) {
      setBanner("err", "Invalid good qty", "Must be 0–99999");
      return;
    }
    if (!Number.isInteger(scrap) || scrap < 0 || scrap > 99999) {
      setBanner("err", "Invalid scrap qty", "Must be 0–99999");
      return;
    }

    if (good > 0) await queueProgress(updateLpn, { delta_qty: good });
    if (scrap > 0) await queueProgress(updateLpn, { scrap_qty: scrap });

    if (status !== "Running") {
      await queueBlock(updateLpn, status, notes);
    }

    // Reset panel fields
    if (updGood) updGood.value = "";
    if (updScrap) updScrap.value = "";
    if (updNotes) updNotes.value = "";
    if (updStatus) updStatus.value = "Running";

    // Keep UPDATE mode, but restart the guided flow
    updStage = "NEED_LPN";
    updBadge = null;
    updInitMo = null;
    if (updatePanel) updatePanel.style.display = "none";

    setBanner("ok", "Done queued", "Scan next LPN");
    setScanPrompt("Scan LPN");
    forceScanFocus();
  });
}

/* ===================== Focus Lock ========================== */
window.addEventListener("load", async () => {
  
  initQcFromRoute();

  renderHistory();
  forceScanFocus();
  retryLoop();

  if (!qcMode) {
    setMode("SCAN"); // sets banner + prompt
  }
});

document.addEventListener("click", forceScanFocus);
scanInput?.addEventListener("blur", forceScanFocus);

/* ===================== Scan Handler ======================== */
scanInput?.addEventListener("keydown", async (e) => {
  if (e.key !== "Tab" && e.key !== "Enter") return;

  e.preventDefault();
  e.stopPropagation();

  const raw = scanInput.value;
  scanInput.value = "";

  const scan = classifyScan(raw);

  try {
    if (scan.type === "EMPTY") return;

    /* ===== QC SCALE MODE (route locked) ===== */
    if (qcMode) {
      if (isCancel(raw)) {
        qcReset("Cancelled by operator");
        forceScanFocus();
        return;
      }

      if (scan.type === "LOC") {
        setBanner("warn", "QC", `Location locked: ${qcLocation}`);
        setScanPrompt("Scan Serial Number");
        forceScanFocus();
        return;
      }

      if (scan.type === "LPN") {
        qcLpn = scan.value;
        qcMo = null;
        setBanner("warn", `QC LPN ${qcLpn}`, "Scan MO#");
        setScanPrompt("Scan MO#");
        forceScanFocus();
        return;
      }

      if (scan.type === "MO") {
        if (!qcLpn) {
          setBanner("err", "Scan Serial Number first");
          setScanPrompt("Scan Serial Number");
          forceScanFocus();
          return;
        }
        qcMo = scan.value;
        setBanner("warn", `MO ${qcMo}`, "Scan or enter quantity");
        setScanPrompt("Scan or enter quantity");
        forceScanFocus();
        return;
      }

      if (scan.type === "QTY") {
        if (!qcLpn || !qcMo) {
          setBanner("err", "MO required before quantity", "LPN → MO → Qty (or CANCEL)");
          setScanPrompt(!qcLpn ? "Scan Serial Number" : "Scan MO#");
          forceScanFocus();
          return;
        }

        const qty = scan.value; // 1–6 digits allowed

        await qcRegisterIfNeeded(qcLpn, qcMo);
        await qcSubmitInitialQty(qcLpn, qty);

        qcReset("QC queued (waiting confirmation)");
        forceScanFocus();
        return;
      }

      setBanner("err", "Invalid QC input", raw);
      setScanPrompt("Scan Serial Number");
      forceScanFocus();
      return;
    }

    /* ===== UPDATE MODE v2 ===== */
    if (mode === "UPDATE") {
      // Allow CANCEL to restart update flow
      if (isCancel(raw)) {
        updStage = "NEED_LPN";
        updBadge = null;
        updInitMo = null;
        if (updatePanel) updatePanel.style.display = "none";
        setBanner("warn", "UPDATE reset", "Scan LPN");
        setScanPrompt("Scan LPN");
        forceScanFocus();
        return;
      }

      // Stage machine
      if (updStage === "NEED_LPN") {
        if (scan.type !== "LPN") {
          setBanner("warn", "UPDATE", "Scan LPN");
          setScanPrompt("Scan LPN");
          forceScanFocus();
          return;
        }

        updateLpn = scan.value;
        hideCompletePrompt();
        updBadge = null;
        updInitMo = null;

        const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
        if (st._404) {
          // unregistered path
          updStage = "NEED_INIT_MO";
          setBanner("warn", "Unregistered pot", "Scan MO# to initialize");
          setScanPrompt("Scan MO#");
          forceScanFocus();
          return;
        }

        lastState = st;
        updStage = "NEED_BADGE";
        setBanner("warn", `UPDATE ${updateLpn}`, "Scan badge");
        setScanPrompt("Scan badge");
        forceScanFocus();
        return;
      }

      if (updStage === "NEED_INIT_MO") {
        if (scan.type !== "MO") {
          setBanner("warn", "Need MO#", "Scan MO# to register this pot");
          setScanPrompt("Scan MO#");
          forceScanFocus();
          return;
        }
        updInitMo = scan.value;
        updStage = "NEED_INIT_QTY";
        setBanner("warn", `MO ${updInitMo}`, "Enter initial quantity");
        setScanPrompt("Enter initial quantity");
        forceScanFocus();
        return;
      }

      if (updStage === "NEED_INIT_QTY") {
        if (scan.type !== "QTY") {
          setBanner("warn", "Need quantity", "Enter initial quantity (digits)");
          setScanPrompt("Enter initial quantity");
          forceScanFocus();
          return;
        }

        // Initialize pot: REGISTER + PROGRESS(initial_qty)
        const initQty = scan.value; // up to 6 digits allowed
        await queueRegister(updateLpn, updInitMo);
        await queueProgress(updateLpn, { initial_qty: initQty, delta_qty: 0 });

        // Now continue update flow
        updStage = "NEED_BADGE";
        setBanner("warn", `UPDATE ${updateLpn}`, "Scan badge");
        setScanPrompt("Scan badge");
        forceScanFocus();
        return;
      }

      if (updStage === "NEED_BADGE") {
        // Badge can be any token; use UNKNOWN or anything not LOC/LPN/MO/QTY
        if (scan.type === "LOC") {
          setBanner("warn", "Need badge first", "Scan badge");
          setScanPrompt("Scan badge");
          forceScanFocus();
          return;
        }
        // Accept any non-empty input as badge (including UNKNOWN)
        updBadge = scan.value;
        updStage = "NEED_MACHINE";
        setBanner("warn", `Badge ${updBadge}`, "Scan machine location");
        setScanPrompt("Scan machine location");
        forceScanFocus();
        return;
      }

      if (updStage === "NEED_MACHINE") {
        if (scan.type !== "LOC") {
          setBanner("warn", "Need machine location", "Scan machine location");
          setScanPrompt("Scan machine location");
          forceScanFocus();
          return;
        }

        activeLocation = scan.value;
        if (activeLocEl) activeLocEl.textContent = scan.value;

        updStage = "READY";
        setBanner("ok", "Ready", "Enter quantities/status and press Done");
        setScanPrompt("Enter quantities or press Done");

        if (updatePanel) updatePanel.style.display = "block";
        forceScanFocus();
        return;
      }

      if (updStage === "READY") {
        // If panel isn't present yet, allow legacy QTY scan behavior as fallback
        if (!updatePanel && scan.type === "QTY") {
          if (!isQtyUpdate(raw.trim())) {
            setBanner("err", "Qty too large", "UPDATE scan qty supports up to 5 digits");
            forceScanFocus();
            return;
          }
          const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
          if (st._404) {
            setBanner("err", "Not registered", "Initialize pot first");
            forceScanFocus();
            return;
          }
          lastState = st;
          const qty = scan.value;
          const payload = (st.initial_qty == null || st.initial_qty <= 0)
            ? { initial_qty: qty, delta_qty: 0 }
            : { delta_qty: qty };
          await queueProgress(updateLpn, payload);
          setBanner("warn", "PROGRESS queued", `${updateLpn} ${JSON.stringify(payload)}`);
          forceScanFocus();
          return;
        }

        // Otherwise, ignore scans in READY and point operator to Done/panel
        setBanner("warn", "UPDATE", "Use the form and press Done (or CANCEL to reset)");
        setScanPrompt("Enter quantities or press Done");
        forceScanFocus();
        return;
      }
    }

    /* ===== SCAN MODE ===== */
    // Location context first
    if (scan.type === "LOC") {
      activeLocation = scan.value;
      if (activeLocEl) activeLocEl.textContent = scan.value;

      setBanner("ok", `Location ${scan.value}`, "Now scan MO# or Serial Number");
      setScanPrompt("Scan MO# or Serial Number");

      upsertHistoryLine(`loc:${scan.value}:${Date.now()}`, {
        key: `loc:${scan.value}:${Date.now()}`,
        okType: "ok",
        main: `LOC ${scan.value}`,
        sub: "Active location set"
      });

      forceScanFocus();
      return;
    }

    // Require location before LPN/MO work in SCAN mode
    if (!activeLocation) {
      setBanner("warn", "Scan Location", "Location required first");
      setScanPrompt("Scan Location");
      forceScanFocus();
      return;
    }

    // LPN scan
    if (scan.type === "LPN") {
      const lpn = scan.value;
      const st = await apiGet(`/lpns/${encodeURIComponent(lpn)}/state`);
      const registered = !st._404 && !!st.registered;

      if (registered) {
        reg = { active: false, lpn: null, mo: null };
        if (registerCard) registerCard.style.display = "none";

        await queueLocationSet(lpn);

        setScanPrompt("Scan next Serial Number");
        forceScanFocus();
        return;
      }

      // start registration
      reg = { active: true, lpn, mo: null };
      if (registerCard) registerCard.style.display = "block";
      if (regLpnEl) regLpnEl.textContent = lpn;
      if (regStatusEl) regStatusEl.textContent = "Scan MO (10 digits) to auto-register…";

      setBanner("warn", `New LPN ${lpn}`, "Scan MO# to register");
      setScanPrompt("Scan MO# to register");

      upsertHistoryLine(`new:${lpn}:${Date.now()}`, {
        key: `new:${lpn}:${Date.now()}`,
        okType: "warn",
        main: `LPN ${lpn}`,
        sub: "Not registered → waiting for MO"
      });

      forceScanFocus();
      return;
    }

    // MO scan (complete registration)
    if (scan.type === "MO") {
      if (!reg.active || !reg.lpn) {
        setBanner("warn", `Ignored MO ${scan.value}`, "No active registration");
        setScanPrompt("Scan MO# or Serial Number");
        forceScanFocus();
        return;
      }

      reg.mo = scan.value;
      await queueRegister(reg.lpn, reg.mo);

      reg = { active: false, lpn: null, mo: null };
      if (registerCard) registerCard.style.display = "none";

      setScanPrompt("Scan next Serial Number");
      forceScanFocus();
      return;
    }

    // Qty in scan mode is ignored
    if (scan.type === "QTY") {
      setBanner("warn", `Ignored Qty ${scan.value}`, "Qty only applies in UPDATE mode");
      setScanPrompt("Scan MO# or Serial Number");
      forceScanFocus();
      return;
    }

    setBanner("err", "Unrecognized scan", scan.value);
    setScanPrompt("Scan MO# or Serial Number");
    forceScanFocus();

  } catch (err) {
    setBanner("err", "Error", err.message);
    upsertHistoryLine(`err:${Date.now()}`, {
      key: `err:${Date.now()}`,
      okType: "err",
      main: "ERROR",
      sub: err.message
    });
    forceScanFocus();
  }
});