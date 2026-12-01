#!/bin/sh
# Creates the bucket and limits the app key to its files. Safe to run again.
set -eu

url=http://storage:7070/readest-files

# The root key is sent on stdin, so it never shows up in the process list.
request() {
  printf 'user = "%s:%s"\n' "$STORAGE_ROOT_ACCESS_KEY" "$STORAGE_ROOT_SECRET_KEY" |
    curl --config - --silent --show-error --output /dev/null --write-out '%{http_code}' \
      --aws-sigv4 aws:amz:us-east-1:s3 --request PUT "$@"
}

tries=0
until curl --silent --output /dev/null http://storage:7070/; do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then
    echo 'storage-setup: the storage did not start' >&2
    exit 1
  fi
  sleep 1
done

# 409 means that the bucket already exists.
status=$(request --data '' "$url")
case $status in
  200 | 409) ;;
  *)
    echo "storage-setup: could not create the bucket ($status)" >&2
    exit 1
    ;;
esac

policy=$(
  cat <<POLICY
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": ["$STORAGE_APP_ACCESS_KEY"] },
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": ["arn:aws:s3:::readest-files/*"]
    }
  ]
}
POLICY
)
status=$(request --header 'Content-Type: application/json' --data-binary "$policy" "$url?policy=")
case $status in
  200 | 204) echo 'storage-setup: done' ;;
  *)
    echo "storage-setup: could not limit the app key ($status)" >&2
    exit 1
    ;;
esac
