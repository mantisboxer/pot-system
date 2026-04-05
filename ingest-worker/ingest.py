import os
import glob
import pandas as pd
import requests
from datetime import datetime

SOURCE_DIR = os.getenv("INGEST_SOURCE_DIR", "/data")
API_BASE = os.getenv("INGEST_API_BASE", "http://api:3000")

SHEET_NAME = "Routing by Item"
SKIPROWS = 13  # Header at A14

files = sorted(
    glob.glob(os.path.join(SOURCE_DIR, "*.xlsb")),
    key=os.path.getmtime,
    reverse=True
)

if not files:
    raise SystemExit("No .xlsb files found")

path = files[0]
mtime = datetime.utcfromtimestamp(os.path.getmtime(path)).isoformat() + "Z"

xls = pd.ExcelFile(path, engine="pyxlsb")
print("Available sheets:", xls.sheet_names, flush=True)

df = pd.read_excel(
    path,
    engine="pyxlsb",
    sheet_name=SHEET_NAME,  
    skiprows=SKIPROWS
)


df.columns = [c.strip() for c in df.columns]
df = df.dropna(how="all")

rows = []

for i, r in df.iterrows():
    if pd.isna(r["Order Number"]) or pd.isna(r["Op Number"]):
        continue

    rows.append({
        "order_number": str(r["Order Number"]).strip(),
        "op_number": int(r["Op Number"]),
        "item_number": str(r["Item Number"]).strip(),
        "description": str(r["Desc"]).strip(),
        "priority": int(r["Priority"]) if not pd.isna(r["Priority"]) else None,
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

resp = requests.post(
    f"{API_BASE}/enrichment/mo",
    json={"rows": rows},
    timeout=120
)

print("POST /enrichment/mo status:", resp.status_code, flush=True)
if resp.status_code != 200:
    print("Response body:", resp.text[:2000], flush=True)
    raise SystemExit("Ingestion failed: API did not accept rows")

print("API response:", resp.json(), flush=True)
print("Parsed rows:", len(rows), flush=True)

print("Upserted rows:", len(rows))

cleanup = requests.post(f"{API_BASE}/enrichment/mo/cleanup", timeout=30)
print("POST /enrichment/mo/cleanup status:", cleanup.status_code, flush=True)
print("Cleanup response:", cleanup.text[:2000], flush=True)

print("Cleanup:", cleanup.json())