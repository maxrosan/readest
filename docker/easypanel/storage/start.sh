#!/bin/sh
# Writes the app's storage account and starts Versity Gateway. The account file
# is rewritten on every start, so .env is the only place to change its key.
set -eu

# The keys go into JSON below, so only plain characters are safe.
for key in "$STORAGE_APP_ACCESS_KEY" "$STORAGE_APP_SECRET_KEY"; do
  case $key in
    '' | *[!A-Za-z0-9]*)
      echo 'storage: the app keys may only have letters and numbers' >&2
      exit 1
      ;;
  esac
done

mkdir -p /meta/iam /meta/sidecar
(
  umask 077
  printf '{"accessAccounts":{"%s":{"access":"%s","secret":"%s","role":"user","userID":0,"groupID":0,"projectID":0}}}' \
    "$STORAGE_APP_ACCESS_KEY" "$STORAGE_APP_ACCESS_KEY" "$STORAGE_APP_SECRET_KEY" \
    > /meta/iam/users.json.new
)
mv /meta/iam/users.json.new /meta/iam/users.json
unset key STORAGE_APP_ACCESS_KEY STORAGE_APP_SECRET_KEY

exec versitygw --port :7070 --region us-east-1 --iam-dir /meta/iam --quiet \
  posix --sidecar /meta/sidecar --fsync /data
