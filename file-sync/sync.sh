
#!/usr/bin/env bash
set -e

DO_HOST="${DO_HOST}"
SRC_DIR="/source"
DEST="root@${DO_HOST}:/opt/pot-system/data"
FILE="WIP by Machine.xlsb"   # <-- set this

while true; do
  echo "Syncing ${FILE}..."
  rsync -av "${SRC_DIR}/${FILE}" "${DEST}/"
  sleep 3
