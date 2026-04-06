import os
import glob
import shutil
import re
import html
import pandas as pd
import requests
from datetime import datetime

ROOT_DIR = os.getenv("INGEST_ROOT_DIR", "/data")
API_BASE = os.getenv("INGEST_API_BASE", "http://api:3000")
ARCHIVE_NAME = os.getenv("INGEST_ARCHIVE_DIRNAME", "Archive")
STRICT_GLOB = os.getenv("INGEST_FILE_GLOB_STRICT", "false").lower() == "true"

# ----------------- HEADER CLEANING -----------------
def clean_header(h: str) -> str:
    """
    Convert ugly Excel headers into db-friendly snake_case:
    - unescape HTML entities (&gt; -> >)
    - lowercase
    - replace non-alphanum with underscore
    - collapse repeats
    """
    h = "" if h is None else str(h)
    h = html.unescape(h)        # turns &gt; into >
    h = h.strip().lower()
    h = re.sub(r"[^a-z0-9]+", "_", h)
    h = re.sub(r"_+", "_", h).strip("_")
    return h

def normalize_df_columns(df: pd.DataFrame) -> pd.DataFrame:
    df.columns = [clean_header(c) for c in df.columns]
    return df

def utc_mtime(path: str) -> str:
    return datetime.utcfromtimestamp(os.path.getmtime(path)).isoformat() + "Z"

def ensure_archive_dir(src_dir: str) -> str:
    arch = os.path.join(src_dir, ARCHIVE_NAME)
    os.makedirs(arch, exist_ok=True)
    return arch

def is_in_archive(path: str) -> bool:
    parts = [p.lower() for p in path.split(os.sep)]
    return ARCHIVE_NAME.lower() in parts

def latest_unarchived_file(src_dir: str, pattern: str):
    if not os.path.isdir(src_dir):
        return None
    files = glob.glob(os.path.join(src_dir, pattern))
    files = [f for f in files if not is_in_archive(f)]
    if not files:
        return None
    files.sort(key=os.path.getmtime, reverse=True)
    return files[0]

def archive_file(path: str):
    src_dir = os.path.dirname(path)
    arch_dir = ensure_archive_dir(src_dir)
    base = os.path.basename(path)
    stamp = datetime.utcnow().strftime("%Y%m%dT%H%M%SZ")
    dst = os.path.join(arch_dir, f"{stamp}__{base}")
    shutil.move(path, dst)
    return dst

def post_json(path: str, payload: dict, timeout=120):
    url = f"{API_BASE}{path}"
    resp = requests.post(url, json=payload, timeout=timeout)
    if resp.status_code != 200:
        raise RuntimeError(f"POST {path} failed ({resp.status_code}): {resp.text[:2000]}")
    return resp.json()

# ----------------- LOGGING HELPER -----------------
def log_discovery(tag: str, folder: str, pattern: str):
    print(f"[{tag}] scan folder: {folder}", flush=True)
    print(f"[{tag}] glob pattern: {pattern} (STRICT_GLOB={STRICT_GLOB})", flush=True)

    if not os.path.isdir(folder):
        print(f"[{tag}] folder does not exist", flush=True)
        return

    raw = glob.glob(os.path.join(folder, pattern))
    raw_sorted = sorted(raw, key=os.path.getmtime, reverse=True)

    print(f"[{tag}] matched files (before archive filter): {len(raw_sorted)}", flush=True)
    for f in raw_sorted[:10]:
        print(f"[{tag}]   - {os.path.basename(f)}  mtime={utc_mtime(f)}", flush=True)
    if len(raw_sorted) > 10:
        print(f"[{tag}]   ... ({len(raw_sorted)-10} more)", flush=True)

    filtered = [f for f in raw_sorted if not is_in_archive(f)]
    print(f"[{tag}] matched files (after archive filter): {len(filtered)}", flush=True)
    for f in filtered[:10]:
        print(f"[{tag}]   - {os.path.basename(f)}  mtime={utc_mtime(f)}", flush=True)
    if len(filtered) > 10:
        print(f"[{tag}]   ... ({len(filtered)-10} more)", flush=True)

# ----------------- DATASET CONFIG -----------------
DATASETS = {
    "priority": {
        "folder": "ASC Priority",
        "engine": "openpyxl",
        "strict_glob": "ASC_Priority*.xlsx",
        "loose_glob": "*.xlsx",
        # use env var if provided; otherwise Sheet1 is a safe default for your sample
        "sheet_name": os.getenv("PRIORITY_SHEET_NAME", "Sheet1").strip() or None,
        "skiprows": int(os.getenv("PRIORITY_SKIPROWS", "0")),
        # after cleaning headers:
        # ITEM_NUMBER -> item_number, Sequence -> sequence
        "required_cols": ["item_number", "sequence"],
        "endpoint": "/ref/priority/ingest",
        "timeout": 180
    },

    "bom": {
        "folder": "Exploded BOM",
        "engine": "pyxlsb",
        "strict_glob": "Exploded BOM*.xlsb",
        "loose_glob": "*.xlsb",
        # You required: skip 5 rows before header
        "skiprows": int(os.getenv("BOM_SKIPROWS", "5")),
        # use env var if provided; otherwise leave None to autodetect via columns
        "sheet_name": (os.getenv("BOM_SHEET_NAME", "").strip() or None),
        "required_cols": ["parent_item_number", "component_item_number"],
        "endpoint": "/ref/bom/ingest",
        "timeout": 300
    },

    "wip": {
        "folder": "WIP by Machine",
        "engine": "pyxlsb",
        "strict_glob": "WIP by Machine*.xlsb",
        "loose_glob": "*.xlsb",
        "sheet_name": os.getenv("WIP_SHEET_NAME", "Routing by Item"),
        "skiprows": int(os.getenv("WIP_SKIPROWS", "13")),
        "endpoint": "/enrichment/mo",
        "cleanup": "/enrichment/mo/cleanup",
        "timeout": 180
    }
}

# ----------------- SHEET PICKING (BOM) -----------------
def pick_sheet_by_columns(path, engine, skiprows, required_cols_clean):
    xl = pd.ExcelFile(path, engine=engine)
    print(f"[bom] available sheets: {xl.sheet_names}", flush=True)

    for s in xl.sheet_names:
        tmp = pd.read_excel(path, engine=engine, sheet_name=s, nrows=5, skiprows=skiprows)
        tmp = normalize_df_columns(tmp)
        if all(c in tmp.columns for c in required_cols_clean):
            return s, xl.sheet_names
    return xl.sheet_names[0], xl.sheet_names

# ----------------- PARSERS -----------------
def parse_priority(path: str, cfg: dict):
    mtime = utc_mtime(path)
    xl = pd.ExcelFile(path, engine=cfg["engine"])
    sheet = cfg["sheet_name"] or xl.sheet_names[0]

    print(f"[priority] reading file={os.path.basename(path)} sheet={sheet} skiprows={cfg['skiprows']}", flush=True)

    df = pd.read_excel(path, engine=cfg["engine"], sheet_name=sheet, skiprows=cfg["skiprows"])
    df = normalize_df_columns(df)

    missing = [c for c in cfg["required_cols"] if c not in df.columns]
    if missing:
        raise RuntimeError(f"[priority] Missing columns {missing}. Found: {df.columns.tolist()}")

    df = df.dropna(subset=["item_number", "sequence"])

    rows = []
    for i, r in df.iterrows():
        sku = str(r["item_number"]).strip()
        if not sku:
            continue
        try:
            seq = int(r["sequence"])
        except:
            continue
        rows.append({
            "sku": sku,
            "priority_seq": seq,
            "source_row": int(i) + 1
        })

    meta = {
        "source_file": os.path.basename(path),
        "source_modified_time": mtime,
        "sheet_name": sheet,
        "skiprows": cfg["skiprows"]
    }
    return meta, rows

def parse_bom(path: str, cfg: dict):
    mtime = utc_mtime(path)
    sheet = cfg["sheet_name"]

    if not sheet:
        sheet, all_sheets = pick_sheet_by_columns(path, cfg["engine"], cfg["skiprows"], cfg["required_cols"])
        print(f"[bom] autodetected sheet={sheet}", flush=True)
    else:
        xl = pd.ExcelFile(path, engine=cfg["engine"])
        print(f"[bom] available sheets: {xl.sheet_names}", flush=True)
        print(f"[bom] using configured sheet={sheet}", flush=True)

    print(f"[bom] reading file={os.path.basename(path)} sheet={sheet} skiprows={cfg['skiprows']}", flush=True)

    df = pd.read_excel(path, engine=cfg["engine"], sheet_name=sheet, skiprows=cfg["skiprows"])
    df = normalize_df_columns(df)

    missing = [c for c in cfg["required_cols"] if c not in df.columns]
    if missing:
        raise RuntimeError(f"[bom] Missing columns {missing}. Found: {df.columns.tolist()}")

    edges = []
    for i, r in df.iterrows():
        parent = str(r.get("parent_item_number", "")).strip()
        comp = str(r.get("component_item_number", "")).strip()
        if not parent or not comp:
            continue

        def to_int(v):
            try: return int(v)
            except: return None

        def to_float(v):
            try: return float(v)
            except: return None

        edges.append({
            "top_parent_sku": str(r.get("top_parent_item_number", "")).strip() or None,
            "parent_sku": parent,
            "component_sku": comp,
            "bom_level": to_int(r.get("bom_level")),
            "op_seq": to_int(r.get("op_seq")),
            "routing_step": str(r.get("routing_step", "")).strip() or None,
            "units_per_hour": to_float(r.get("units_per_hour")),
            "pieces_per": to_float(r.get("pieces_per")),
            "lot_size_qty": to_float(r.get("lot_size_qty")),
            "pre": to_float(r.get("pre")),
            "post": to_float(r.get("post")),
            "mfg_hours": to_float(r.get("mfg_hours")),
            "queue_hours": to_float(r.get("queue_hours")),
            "source_row": int(i) + 1
        })

    meta = {
        "source_file": os.path.basename(path),
        "source_modified_time": mtime,
        "sheet_name": sheet,
        "skiprows": cfg["skiprows"]
    }
    return meta, edges

def parse_wip(path: str, cfg: dict):
    mtime = utc_mtime(path)
    print(f"[wip] reading file={os.path.basename(path)} sheet={cfg['sheet_name']} skiprows={cfg['skiprows']}", flush=True)

    df = pd.read_excel(path, engine=cfg["engine"], sheet_name=cfg["sheet_name"], skiprows=cfg["skiprows"])
    df.columns = [str(c).strip() for c in df.columns]
    df = df.dropna(how="all")

    rows = []
    for i, r in df.iterrows():
        if pd.isna(r.get("Order Number")) or pd.isna(r.get("Op Number")):
            continue
        rows.append({
            "order_number": str(r["Order Number"]).strip(),
            "op_number": int(r["Op Number"]),
            "item_number": str(r["Item Number"]).strip(),
            "description": str(r["Desc"]).strip(),
            "priority": int(r["Priority"]) if not pd.isna(r.get("Priority")) else None,
            "priority_class": str(r["Priority Class"]).strip(),
            "mo_status": str(r["MO Status"]).strip(),
            "reporting_code": str(r["REPORTING_CODE"]).strip(),
            "area": str(r["AREA"]).strip(),
            "loc": str(r["Loc"]).strip(),
            "loc_desc": str(r["Loc Desc"]).strip(),
            "source_file": os.path.basename(path),
            "source_row": int(i) + 1,
            "source_modified_time": mtime
        })

    meta = {"source_file": os.path.basename(path), "source_modified_time": mtime}
    return meta, rows

# ----------------- INGEST RUNNERS -----------------
def ingest_priority():
    cfg = DATASETS["priority"]
    folder = os.path.join(ROOT_DIR, cfg["folder"])
    pattern = cfg["strict_glob"] if STRICT_GLOB else cfg["loose_glob"]

    log_discovery("priority", folder, pattern)

    path = latest_unarchived_file(folder, pattern)
    if not path:
        print("[priority] No files found (skipping)", flush=True)
        return

    print(f"[priority] selected file: {os.path.basename(path)}", flush=True)
    meta, rows = parse_priority(path, cfg)
    print(f"[priority] Parsed rows={len(rows)} file={meta['source_file']} sheet={meta['sheet_name']}", flush=True)

    post_json(cfg["endpoint"], {"meta": meta, "rows": rows}, timeout=cfg["timeout"])
    print(f"[priority] Ingest complete for {path} (no archive on this filesystem)", flush=True)

def ingest_bom():
    cfg = DATASETS["bom"]
    folder = os.path.join(ROOT_DIR, cfg["folder"])
    pattern = cfg["strict_glob"] if STRICT_GLOB else cfg["loose_glob"]

    log_discovery("bom", folder, pattern)

    path = latest_unarchived_file(folder, pattern)
    if not path:
        print("[bom] No files found (skipping)", flush=True)
        return

    print(f"[bom] selected file: {os.path.basename(path)}", flush=True)
    meta, edges = parse_bom(path, cfg)
    print(f"[bom] Parsed edges={len(edges)} file={meta['source_file']} sheet={meta['sheet_name']} skiprows={meta['skiprows']}", flush=True)

    post_json(cfg["endpoint"], {"meta": meta, "edges": edges}, timeout=cfg["timeout"])
    archived = archive_file(path)
    print(f"[bom] Archived to {archived}", flush=True)

def ingest_wip():
    cfg = DATASETS["wip"]
    folder = os.path.join(ROOT_DIR, cfg["folder"])
    pattern = cfg["strict_glob"] if STRICT_GLOB else cfg["loose_glob"]

    log_discovery("wip", folder, pattern)

    path = latest_unarchived_file(folder, pattern)
    if not path:
        print("[wip] No files found (skipping)", flush=True)
        return

    print(f"[wip] selected file: {os.path.basename(path)}", flush=True)
    meta, rows = parse_wip(path, cfg)
    print(f"[wip] Parsed rows={len(rows)} file={meta['source_file']}", flush=True)

    post_json(cfg["endpoint"], {"rows": rows}, timeout=cfg["timeout"])
    if cfg.get("cleanup"):
        post_json(cfg["cleanup"], {}, timeout=60)

    archived = archive_file(path)
    print(f"[wip] Archived to {archived}", flush=True)

if __name__ == "__main__":
    ingest_wip()
    ingest_priority()
    ingest_bom()
    print("Ingest complete", flush=True)