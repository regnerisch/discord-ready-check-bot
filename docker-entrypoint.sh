#!/bin/sh
set -eu

upstream_entrypoint=/usr/local/bin/docker-entrypoint.sh

if [ "$(id -u)" -ne 0 ]; then
  exec "$upstream_entrypoint" "$@"
fi

as_node() {
  setpriv --reuid=node --regid=node --init-groups --no-new-privs -- "$@"
}

grant_access() {
  path=$1
  mode=$2
  if ! chown --no-dereference node:node -- "$path" || ! as_node chmod "$mode" -- "$path"; then
    printf 'Ready Check could not prepare SQLite storage at %s for the node user. Check that the mount allows writes and ownership changes.\n' "$path" >&2
    exit 1
  fi
}

database_path=${DATABASE_PATH:-data/ready-check.sqlite}
if [ "$database_path" != ':memory:' ]; then
  data_dir=$(dirname -- "$database_path")
  mkdir -p -- "$data_dir"
  if ! as_node sh -c '[ -w "$1" ] && [ -x "$1" ]' sh "$data_dir"; then
    grant_access "$data_dir" u+rwx
  fi

  for file in "$database_path" "$database_path-wal" "$database_path-shm" "$database_path-journal"; do
    if [ -f "$file" ] && ! as_node sh -c '[ -r "$1" ] && [ -w "$1" ]' sh "$file"; then
      grant_access "$file" u+rw
    fi
  done
fi

exec setpriv --reuid=node --regid=node --init-groups --no-new-privs -- "$upstream_entrypoint" "$@"
