#!/usr/bin/env bash
set -euo pipefail

# ================= CONFIG =================
API_URL="http://localhost:3000"
DB_SERVICE="db"
DB_USER="pot"
DB_NAME="potdb"

LOC_A="A-01-01"
LOC_B="A-01-02"
LOC_C="B-02-01"

SERIES1_COUNT=7
SERIES2_COUNT=6

TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# =============== Helpers =================
psql_q () {
  docker compose exec -T "$DB_SERVICE" psql -U "$DB_USER" -d "$DB_NAME" -c "$1"
}

rand_lpn () {
  python - <<'PY'
import random
print(str(random.randint(1000000, 9999999)))
PY
}

post_json () {
  local url="$1"
  local body="$2"
  local tmp
  tmp="$(mktemp)"
  local code
  code="$(curl -sS -o "$tmp" -w "%{http_code}" \
    -H "Content-Type: application/json" \
    -X POST "$url" -d "$body")"
  local resp
  resp="$(cat "$tmp")"
  rm -f "$tmp"
  echo "$code" "$resp"
}

expect_code () {
  local got="$1"
  local want="$2"
  local msg="$3"
  if [[ "$got" != "$want" ]]; then
    echo "❌ FAIL: $msg (expected $want, got $got)"
    exit 1
  fi
}

mk_register () {
  cat <<JSON
{
  "event_type":"REGISTER",
  "event_time":"$TS",
  "lpn":"$1",
  "mo":"1234567890",
  "location":"$2",
  "device_type":"TEST_SCRIPT",
  "idempotency_key":"$3",
  "event_payload":{}
}
JSON
}

mk_location () {
  cat <<JSON
{
  "event_type":"LOCATION_SET",
  "event_time":"$TS",
  "lpn":"$1",
  "location":"$2",
  "device_type":"TEST_SCRIPT",
  "idempotency_key":"$3"
}
JSON
}

echo "== POT Tracker FULL robustness test =="
echo "Time: $TS"
echo

# =============== 0) Health =================
echo "---- 0) API health ----"
curl -sS "$API_URL/healthz" | cat
echo -e "\n"

# =============== 1) SERIES 1: new pots @ LOC_A ==============
echo "---- 1) SERIES 1: register $SERIES1_COUNT new pots @ $LOC_A ----"
SER1=()
for i in $(seq 1 "$SERIES1_COUNT"); do
  LPN="$(rand_lpn)"
  SER1+=("$LPN")

  IDK="s1-reg-$LPN"
  read CODE RESP < <(post_json "$API_URL/events" "$(mk_register "$LPN" "$LOC_A" "$IDK")")
  expect_code "$CODE" "200" "REGISTER should succeed ($LPN)"
  echo "  ✅ REGISTER $LPN @ $LOC_A"

  # Double MO scan attempt (should be blocked)
  IDK2="s1-reg2-$LPN"
  read CODE2 RESP2 < <(post_json "$API_URL/events" "$(mk_register "$LPN" "$LOC_A" "$IDK2")")
  expect_code "$CODE2" "409" "Double REGISTER must be blocked ($LPN)"
done
echo

# =============== 2) Switch location, SERIES 2 new pots @ LOC_B ==========
echo "---- 2) SERIES 2: switch to $LOC_B, register $SERIES2_COUNT new pots ----"
SER2=()
for i in $(seq 1 "$SERIES2_COUNT"); do
  LPN="$(rand_lpn)"
  SER2+=("$LPN")

  IDK="s2-reg-$LPN"
  read CODE RESP < <(post_json "$API_URL/events" "$(mk_register "$LPN" "$LOC_B" "$IDK")")
  expect_code "$CODE" "200" "REGISTER should succeed ($LPN)"
  echo "  ✅ REGISTER $LPN @ $LOC_B"
done
echo

# =============== 3) MOVEMENT TEST: mix old + new ==========
echo "---- 3) MOVEMENT: move some pots to $LOC_C (mix old + new) ----"
MOVE_SET=("${SER1[@]:0:4}" "${SER2[@]:0:3}")
for LPN in "${MOVE_SET[@]}"; do
  IDK="mv-$LOC_C-$LPN"
  read CODE RESP < <(post_json "$API_URL/events" "$(mk_location "$LPN" "$LOC_C" "$IDK")")
  expect_code "$CODE" "200" "LOCATION_SET should succeed ($LPN)"
  echo "  ✅ MOVE $LPN → $LOC_C"
done
echo

# =============== 4) Re-scan some from LOC_C back to LOC_A ==========
echo "---- 4) MOVE BACK: rescan some pots back to $LOC_A ----"
RETURN_SET=("${MOVE_SET[@]:0:3}")
for LPN in "${RETURN_SET[@]}"; do
  IDK="mv-$LOC_A-$LPN"
  read CODE RESP < <(post_json "$API_URL/events" "$(mk_location "$LPN" "$LOC_A" "$IDK")")
  expect_code "$CODE" "200" "LOCATION_SET back should succeed ($LPN)"
  echo "  ✅ MOVE BACK $LPN → $LOC_A"
done
echo

# =============== 5) Validate /state for samples ==========
echo "---- 5) Validate /state for a few pots ----"
CHECK1="${SER1[0]}"
CHECK2="${SER2[0]}"

echo "State for $CHECK1:"
curl -sS "$API_URL/lpns/$CHECK1/state" | cat
echo -e "\nState for $CHECK2:"
curl -sS "$API_URL/lpns/$CHECK2/state" | cat
echo

# =============== 6) Timeline sanity for one pot ==========
echo "---- 6) Timeline sanity check ----"
SPOT="$CHECK1"
psql_q "SELECT event_type,lpn,mo,location,event_time,ingest_time FROM pot_events WHERE lpn='$SPOT' ORDER BY ingest_time;" | cat
echo

echo "✅ FULL robustness test completed successfully."