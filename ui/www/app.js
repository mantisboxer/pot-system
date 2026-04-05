/**************************************************************
 * POT TRACKER – UI (DROP-IN)
 * SCAN mode:
 *   - LOC → context
 *   - LPN registered → LOCATION_SET
 *   - LPN new → scan MO → REGISTER (qty deferred)
 *
 * UPDATE mode (explicit):
 *   - LPN selects pot
 *   - LOC optional (machine context)
 *   - QTY:
 *       if initial_qty missing → PROGRESS { initial_qty: QTY, delta_qty: 0 }
 *       else → PROGRESS { delta_qty: QTY }
 *   - after confirmed PROGRESS: fetch /state and prompt COMPLETE if should_prompt_complete
 *
 * Reliability:
 *   - IndexedDB outbox + retry-until-ack
 *   - History line updates in place: QUEUED → CONFIRMED / FAILED
 **************************************************************/

const API_BASE = "/api";

// UUID generator that works on HTTP and HTTPS
function makeUUID() {
  // RFC4122 v4 using getRandomValues (works on http://)
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes); // allowed in insecure contexts [2](https://m365corner.com/m365-powershell/using-invoke-mggraphrequest-to-retrieve-onedrive-information.html)

  // version 4
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  // variant RFC4122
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

// registration buffer (SCAN mode)
let reg = { active: false, lpn: null, mo: null };

// UPDATE mode state
let mode = "SCAN";          // "SCAN" | "UPDATE"
let updateLpn = null;       // currently selected pot in UPDATE mode
let lastState = null;       // cached state for updateLpn

// last 5 history lines
const history = [];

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

// UPDATE UI
const updateToggle = document.getElementById("updateToggle");

// completion prompt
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

function forceScanFocus() {
  setTimeout(() => scanInput?.focus({ preventScroll: true }), 0);
}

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

function startReg(lpn) {
  reg = { active: true, lpn, mo: null };
  if (registerCard) registerCard.style.display = "block";
  if (regLpnEl) regLpnEl.textContent = lpn;
  if (regStatusEl) regStatusEl.textContent = "Scan MO (10 digits) to auto-register…";
}

function resetReg() {
  reg = { active: false, lpn: null, mo: null };
  if (registerCard) registerCard.style.display = "none";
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

/* ====================== Scan Grammar ======================= */
function isLPN(v) { return /^\d{7}$/.test(v); }
function isMO(v) { return /^\d{10}$/.test(v); }
function isQty(v) { return /^\d{1,5}$/.test(v); }   // <= 5 digits
function isLocation(v) { return v.includes("-"); }

function classifyScan(raw) {
  const v = raw.trim();
  if (!v) return { type: "EMPTY" };

  // Order matters; QTY is distinct from LPN/MO by length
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

  // show queued line
  upsertHistoryLine(historyKey, historyLineQueued);
  setBanner("warn", "QUEUED", historyLineQueued.sub || "Waiting for server confirmation…");

  // try immediately
  trySend(rec).catch(() => {});
}

async function onConfirmed(evt) {
  // If we are in UPDATE mode and this affects the selected pot, refresh state and prompt if needed
  if (mode === "UPDATE" && updateLpn && evt.lpn === updateLpn) {
    try {
      const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
      if (!st._404) {
        lastState = st;
        // Prompt when totals meet/exceed initial (initial must be >0)
        if (st.should_prompt_complete) {
          setBanner("warn", "Prompt", "Completed meets/exceeds initial — confirm completion?");
          showCompletePrompt(st);
        } else {
          hideCompletePrompt();
          setBanner("ok", "Updated", stateSummary(st));
        }
      }
    } catch {
      // ignore refresh errors
    }
  }
}

async function trySend(rec) {
  rec.attempts += 1;
  rec.lastAttempt = Date.now();
  await idbPut(rec);

  const { ok, status, data } = await apiPostEx("/events", rec.event);

  // success or idempotent conflict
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

  // permanent client error: do not retry forever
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

  // transient (5xx, network): keep queued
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

async function queueRegister(lpn, mo) {
  if (!activeLocation) throw new Error("Scan a location first");

  const idk = makeUUID();
  const evt = {
    event_type: "REGISTER",
    event_time: new Date().toISOString(),
    lpn,
    mo,
    location: activeLocation,
    device_type: "WEB_SCANNER",
    idempotency_key: idk,
    event_payload: {} // qty deferred
  };

  await enqueueAndSend(evt, idk, {
    key: idk,
    okType: "warn",
    main: `REGISTER ${lpn}`,
    sub: `Queued MO ${mo} @ ${activeLocation}`
  });
}

async function queueProgress(lpn, payload) {
  const idk = makeUUID();
  const evt = {
    event_type: "PROGRESS",
    event_time: new Date().toISOString(),
    lpn,
    location: activeLocation ?? null,
    device_type: "WEB_SCANNER",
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

/* ===================== UPDATE MODE UI ======================= */
function setMode(newMode) {
  mode = newMode;
  updateLpn = null;
  lastState = null;
  hideCompletePrompt();
  resetReg();

  if (updateToggle) {
    updateToggle.textContent = mode === "UPDATE" ? "UPDATE MODE: ON" : "UPDATE MODE: OFF";
  }

  setBanner(
    mode === "UPDATE" ? "warn" : "ok",
    mode === "UPDATE" ? "UPDATE MODE" : "SCAN MODE",
    mode === "UPDATE" ? "Scan LPN → Qty (auto-start/resume). Location optional (machine)." : "Scan Location → LPNs. New LPNs: scan MO."
  );
}

updateToggle?.addEventListener("click", () => {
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

/* ===================== Focus Lock ========================== */
window.addEventListener("load", async () => {
  setBanner("warn", "Ready", "Waiting for scans…");
  renderHistory();
  forceScanFocus();
  retryLoop();
  if (updateToggle) updateToggle.textContent = "UPDATE MODE: OFF";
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

    // LOCATION always sets context (machine/location)
    if (scan.type === "LOC") {
      activeLocation = scan.value;
      activeLocEl.textContent = scan.value;

      setBanner("ok", `Location ${scan.value}`, mode === "UPDATE" ? "Update mode context set" : "Now scan LPNs");
      upsertHistoryLine(`loc:${scan.value}:${Date.now()}`, {
        key: `loc:${scan.value}:${Date.now()}`,
        okType: "ok",
        main: `LOC ${scan.value}`,
        sub: "Active location set"
      });

      forceScanFocus();
      return;
    }

    // ===== UPDATE MODE PATH =====
    if (mode === "UPDATE") {
      if (scan.type === "LPN") {
        updateLpn = scan.value;
        hideCompletePrompt();

        const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
        if (st._404) {
          setBanner("err", "Not registered", "Register pot before updating");
          forceScanFocus();
          return;
        }

        lastState = st;
        setBanner("warn", `UPDATE ${updateLpn}`, stateSummary(st));
        upsertHistoryLine(`upd:${updateLpn}:${Date.now()}`, {
          key: `upd:${updateLpn}:${Date.now()}`,
          okType: "warn",
          main: `UPDATE select ${updateLpn}`,
          sub: stateSummary(st)
        });

        forceScanFocus();
        return;
      }

      if (scan.type === "QTY") {
        if (!updateLpn) {
          setBanner("err", "Scan LPN first", "UPDATE mode requires a selected pot");
          forceScanFocus();
          return;
        }

        // refresh state to decide if qty is initial_qty or delta_qty
        const st = await apiGet(`/lpns/${encodeURIComponent(updateLpn)}/state`);
        if (st._404) {
          setBanner("err", "Not registered", "Register pot before updating");
          forceScanFocus();
          return;
        }
        lastState = st;

        const qty = scan.value;

        // If no initial_qty yet -> set initial_qty, with delta 0 (does NOT count as completed work)
        const payload = (st.initial_qty == null || st.initial_qty <= 0)
          ? { initial_qty: qty, delta_qty: 0 }
          : { delta_qty: qty };

        await queueProgress(updateLpn, payload);
        setBanner("warn", "PROGRESS queued", `${updateLpn} ${JSON.stringify(payload)}`);
        forceScanFocus();
        return;
      }

      // Ignore MO scans in UPDATE mode (MO reassignment not allowed)
      if (scan.type === "MO") {
        setBanner("warn", `Ignored MO ${scan.value}`, "MO reassignment is not allowed");
        upsertHistoryLine(`mo-ignored:${scan.value}:${Date.now()}`, {
          key: `mo-ignored:${scan.value}:${Date.now()}`,
          okType: "warn",
          main: `MO ${scan.value}`,
          sub: "Ignored (UPDATE mode)"
        });
        forceScanFocus();
        return;
      }

      // If we get here, it's unknown in UPDATE mode
      setBanner("err", "Unrecognized in UPDATE", scan.value);
      forceScanFocus();
      return;
    }

    // ===== SCAN MODE PATH =====
    if (scan.type === "LPN") {
      const lpn = scan.value;

      const st = await apiGet(`/lpns/${encodeURIComponent(lpn)}/state`);
      const registered = !st._404 && !!st.registered;

      if (registered) {
        resetReg();
        await queueLocationSet(lpn);
        forceScanFocus();
        return;
      }

      startReg(lpn);
      setBanner("warn", `New LPN ${lpn}`, "Scan MO to register");
      upsertHistoryLine(`new:${lpn}:${Date.now()}`, {
        key: `new:${lpn}:${Date.now()}`,
        okType: "warn",
        main: `LPN ${lpn}`,
        sub: "Not registered → waiting for MO"
      });
      forceScanFocus();
      return;
    }

    if (scan.type === "MO") {
      if (!reg.active || !reg.lpn) {
        setBanner("warn", `Ignored MO ${scan.value}`, "No active registration (likely already registered)");
        upsertHistoryLine(`mo-ignored:${scan.value}:${Date.now()}`, {
          key: `mo-ignored:${scan.value}:${Date.now()}`,
          okType: "warn",
          main: `MO ${scan.value}`,
          sub: "Ignored (no active registration)"
        });
        forceScanFocus();
        return;
      }

      reg.mo = scan.value;
      const lpn = reg.lpn;
      const mo = reg.mo;

      await queueRegister(lpn, mo);
      resetReg();
      forceScanFocus();
      return;
    }

    // In SCAN mode, ignore qty (reserved for UPDATE mode)
    if (scan.type === "QTY") {
      setBanner("warn", `Ignored Qty ${scan.value}`, "Qty only applies in UPDATE mode");
      upsertHistoryLine(`qty-ignored:${scan.value}:${Date.now()}`, {
        key: `qty-ignored:${scan.value}:${Date.now()}`,
        okType: "warn",
        main: `QTY ${scan.value}`,
        sub: "Ignored (SCAN mode)"
      });
      forceScanFocus();
      return;
    }

    // UNKNOWN
    setBanner("err", "Unrecognized scan", scan.value);
    upsertHistoryLine(`unk:${scan.value}:${Date.now()}`, {
      key: `unk:${scan.value}:${Date.now()}`,
      okType: "err",
      main: `UNKNOWN ${scan.value}`,
      sub: "No match (LPN/MO/QTY/LOC)"
    });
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
