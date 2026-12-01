#!/bin/bash
# Encrypted backups of Readest Cloud. In the backup container's terminal:
#   bash /backup.sh setup    saves the Google Drive access and the alert address
#   bash /backup.sh now      backs up now
#   bash /backup.sh list     lists the valid backups
# The container itself runs `loop`: a backup a day and a space check every hour.
# `restore` only works in restore.compose.yaml, on empty volumes.
set -euo pipefail

GB=$((1024 ** 3))
MIN_FREE=$((20 * GB))
MAX_FILES=$((20 * GB))
WAIT_LIMIT=600   # seconds for requests in progress, such as uploads, to end
PAUSE_LIMIT=1800 # seconds for the whole pause
HOUR=06          # UTC

PAUSED=/control/paused
COPY=/work/copy
PING=/config/ping-url
export RCLONE_CONFIG=/config/rclone.conf
export RESTIC_REPOSITORY=${RESTIC_REPOSITORY:-rclone:gdrive:readest-backup}
export RESTIC_CACHE_DIR=/work/cache
# Less memory, at the cost of some speed
export GOGC=20 GOMAXPROCS=1 RCLONE_TRANSFERS=2 RCLONE_DRIVE_CHUNK_SIZE=8M

# A new container doesn't have this folder, and the space check needs it too.
mkdir -p /work

log() { echo "backup: $*"; }
fail() {
  log "$*" >&2
  exit 1
}
is_ready() { [ -s "$RCLONE_CONFIG" ] && [ -s "$PING" ]; }

# An external service gets these and also notices when they stop coming. The
# address works like a password, so it is sent on stdin.
send() {
  printf 'url = "%s%s"\n' "$(cat "$PING")" "$1" |
    curl --config - -fsS -o /dev/null --max-time 20 --retry 3 --data-raw "$2" ||
    log 'could not reach the alert service' >&2
}

setup() {
  [ -t 0 ] || fail 'run this in an interactive terminal'
  umask 077
  trap 'stty echo' EXIT
  stty -echo
  echo 'Paste the [gdrive] section of rclone.conf, press Enter, then Ctrl+D:'
  cat > "$RCLONE_CONFIG.new"
  grep -q '^\[gdrive\]' "$RCLONE_CONFIG.new" || fail 'the [gdrive] section is missing'
  grep -q '^scope *= *drive\.file *$' "$RCLONE_CONFIG.new" ||
    fail 'the scope must be drive.file, which only allows files created by rclone'
  # rclone's shared client stops working during 2026
  grep -q '^client_id *= *[^ ]' "$RCLONE_CONFIG.new" &&
    grep -q '^client_secret *= *[^ ]' "$RCLONE_CONFIG.new" ||
    fail 'use your own client_id and client_secret'
  echo 'Paste the alert address (https://...) and press Enter:'
  read -r address
  [[ $address =~ ^https://[^\"[:space:]]+$ ]] || fail 'that is not a valid https address'
  [[ $address != *https://*https://* ]] || fail 'the address was pasted twice'
  RCLONE_CONFIG=$RCLONE_CONFIG.new rclone mkdir gdrive:readest-backup
  mv "$RCLONE_CONFIG.new" "$RCLONE_CONFIG"
  printf '%s' "$address" > "$PING"
  echo 'Saved. Google Drive works.'
}

check_space() {
  local files free
  files=$(du -sb /data/files | cut -f1)
  free=$(df -B1 --output=avail /work | tail -n 1)
  if [ "$files" -ge "$MAX_FILES" ]; then
    send /fail "Books use $((files / GB)) GB. The limit is 20 GB."
  elif [ "$free" -lt "$MIN_FREE" ]; then
    send /fail "The server has $((free / GB)) GB free. The limit is 20 GB."
  fi
}

# The copy must not leave less than the limit free.
check_room() {
  local free files db
  free=$(df -B1 --output=avail /work | tail -n 1)
  files=$(du -sbc /data/* | tail -n 1 | cut -f1)
  db=$(psql -X -Atc 'SELECT sum(pg_database_size(oid))::bigint FROM pg_database')
  [ $((free - files - db - GB)) -ge "$MIN_FREE" ] || fail 'not enough free space for the copy'
}

# Edge counts the requests it is handling, and one of them is this one.
wait_for_requests() {
  local limit=$((SECONDS + WAIT_LIMIT)) quiet=0 busy
  while [ "$quiet" -lt 3 ]; do
    [ "$SECONDS" -lt "$limit" ] || fail 'requests in progress took too long'
    busy=$(curl -fsS --max-time 5 http://edge:8080/ | awk '/^Reading/ { print $2 + $4 }')
    if [ "$busy" = 1 ]; then quiet=$((quiet + 1)); else quiet=0; fi
    sleep 1
  done
}

# Stops a command that would make the pause too long.
while_paused() {
  local left=$((pause_end - SECONDS))
  [ "$left" -gt 0 ] || fail 'the pause took too long'
  timeout "$left" "$@"
}

# Every book marked as uploaded must have its file in the copy. Uploads that
# didn't finish aren't marked, so they don't matter.
check_books() {
  local key size path missing=0
  declare -A found=()
  while IFS=$'\t' read -r book key size; do
    path=$COPY/files/readest-files/$key
    found[$book]=${found[$book]:-0}
    if [ -n "$key" ] && [ -f "$path" ] && [ "$(stat -c %s "$path")" = "$size" ]; then
      found[$book]=1
    fi
  done < "$COPY.books"
  for book in "${!found[@]}"; do
    [ "${found[$book]}" = 1 ] || missing=$((missing + 1))
  done
  [ "$missing" = 0 ] || fail "$missing uploaded books have no file"
  log "books checked: ${#found[@]}"
}

finish() {
  local code=$1
  rm -f "$PAUSED"
  rm -rf "$COPY" "$COPY.books"
  if [ "$code" != 0 ]; then
    log "FAILED: $step" >&2
    send /fail "The backup failed: $step"
  fi
}

backup() {
  is_ready || fail 'run setup first'
  exec 9> /work/lock
  flock -n 9 || fail 'another backup is running'
  # From here on, anything that goes wrong ends the pause and sends an alert.
  step='preparing'
  trap 'finish $?' EXIT
  trap 'exit 143' TERM INT
  rm -rf "$COPY" "$COPY.books"
  mkdir -p "$COPY"
  step='checking the free space'
  check_room

  step='waiting for requests in progress'
  pause_end=$((SECONDS + PAUSE_LIMIT))
  touch "$PAUSED"
  wait_for_requests
  local from=$SECONDS
  step='copying the database'
  while_paused pg_basebackup -D "$COPY/db-data" -X stream -c fast --no-password
  step='copying the database settings'
  while_paused cp -a /data/db-config "$COPY/"
  step='copying the files'
  while_paused cp -a /data/files "$COPY/"
  step='copying the storage metadata'
  while_paused cp -a /data/files-meta "$COPY/"
  step='listing the books'
  while_paused psql -X -At -F $'\t' -v ON_ERROR_STOP=1 -o "$COPY.books" -c "
    SELECT b.user_id || '/' || b.book_hash, coalesce(f.file_key, ''), coalesce(f.file_size, 0)
    FROM public.books b
    LEFT JOIN public.files f ON f.user_id = b.user_id AND f.book_hash = b.book_hash
      AND f.deleted_at IS NULL AND f.file_key NOT LIKE '%/cover.png'
    WHERE b.uploaded_at IS NOT NULL AND b.deleted_at IS NULL"
  rm -f "$PAUSED"
  log "copied in $((SECONDS - from)) s, and the app is available again"

  step='checking the database copy'
  pg_verifybackup --quiet "$COPY/db-data"
  step='checking the books'
  check_books

  step='opening the backup folder'
  # Creating it only works the first time, so this can't replace any backup.
  restic cat config > /dev/null 2>&1 || restic init
  restic unlock
  step='uploading'
  local id
  id=$(restic backup --json --host readest --tag pending "$COPY" |
    grep -o '"snapshot_id":"[0-9a-f]*"' | tail -n 1 | cut -d '"' -f 4)
  [ -n "$id" ] || fail 'restic created no backup'
  step='reading back all the uploaded data'
  restic check --read-data
  restic tag --set valid "$id"

  # Only now, with a new valid backup, are old and incomplete ones removed.
  step='removing old backups'
  restic forget --host readest --tag pending --unsafe-allow-remove-all --group-by host
  restic forget --host readest --tag valid --group-by host --prune \
    --keep-last 1 --keep-daily 7 --keep-weekly 4 --keep-monthly 3
  step='done'
  log 'DONE: the backup is valid'
  send '' 'The backup is valid'
}

loop() {
  # Left behind if this container was stopped in the middle of a backup
  rm -f "$PAUSED"
  trap 'rm -f "$PAUSED"; exit 0' TERM INT
  local done_on='' checked=''
  while :; do
    if is_ready; then
      if [ "$(date -u +%H)" = "$HOUR" ] && [ "$done_on" != "$(date -u +%F)" ]; then
        done_on=$(date -u +%F)
        # A separate process, so one failed backup doesn't stop the next ones
        bash "$0" now &
        wait $! || log 'the next try is tomorrow'
      fi
      if [ "$checked" != "$(date -u +%F-%H)" ]; then
        checked=$(date -u +%F-%H)
        check_space || log 'could not check the space' >&2
      fi
    elif [ "$checked" != "$(date -u +%F-%H)" ]; then
      checked=$(date -u +%F-%H)
      log 'NOT SET UP, SO THERE ARE NO BACKUPS. Run: bash /backup.sh setup'
    fi
    sleep 60 &
    wait $!
  done
}

restore() {
  local name
  for name in db-data db-config files files-meta; do
    mountpoint -q "/restore/$name" || fail 'use restore.compose.yaml'
    [ -z "$(ls -A "/restore/$name")" ] || fail "the volume for $name is not empty"
  done
  # Nothing is written before all the data is read and checked.
  restic check --read-data
  for name in db-data db-config files files-meta; do
    restic restore "latest:$COPY/$name" --host readest --tag valid --verify \
      --target "/restore/$name"
  done
  # The copy was made by root, but the database runs as its own user.
  chown -R postgres:postgres /restore/db-data
  chmod 700 /restore/db-data
  log 'DONE: restored to the new volumes'
}

case ${1:-} in
  setup) setup ;;
  now) backup ;;
  list) restic snapshots --host readest --tag valid ;;
  loop) loop ;;
  restore) restore ;;
  *) fail 'use setup, now, list, loop or restore' ;;
esac
