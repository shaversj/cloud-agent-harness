#!/bin/sh
# Run in the Compose project directory during an exclusive maintenance window.
set -eu
umask 077
fail() { echo "$*" >&2; exit 1; }
[ "$#" = 2 ] || fail 'Usage: sh test/integration/backup.sh backup|restore DIRECTORY'
action=$1
dir=$2
case "$dir" in /*) ;; *) dir="$PWD/$dir";; esac
case "$action" in backup|restore) ;; *) fail 'Expected backup or restore';; esac

# The database must be ready, and app/lifecycle containers must exist but be stopped.
app=$(docker compose ps -aq app)
lifecycle=$(docker compose ps -aq lifecycle)
[ -n "$app" ] && [ -n "$lifecycle" ] || fail 'Create app and lifecycle containers before maintenance'
for id in "$app" "$lifecycle"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$id")" = false ] || fail 'Stop app and lifecycle before maintenance'
done
[ -z "$(docker ps -q --filter label=harness=cloud-agent)" ] || fail 'Drain harness workloads before maintenance'
sql() { docker compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U harness -d harness -c "$1"; }
[ "$(sql 'SELECT pg_try_advisory_lock(4924753714331179057)')" = t ] || fail 'Stop the database owner and local runners before maintenance'
metadata=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$lifecycle")
control=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/harness"}}{{.Name}}{{end}}{{end}}' "$app")
tool=$(docker inspect -f '{{.Image}}' "$lifecycle")
[ -n "$control" ] && [ -n "$metadata" ] || fail 'Named lifecycle and control volumes are required'
volume() {
  name=$1 mode=$2
  shift 2
  executable=$1; shift
  docker run --rm -i --network none --read-only --tmpfs /tmp -v "$name:/volume:$mode" --entrypoint "$executable" "$tool" "$@"
}

if [ "$action" = backup ]; then
  mkdir "$dir" || fail 'Choose a new backup directory'
  # Include all Ready snapshots, including an in-flight selection or retirement.
  volume "$metadata" ro python -c '
import pathlib,shutil,sqlite3,uuid
# Read a private copy so SQLite can recover the stopped server WAL without touching its volume.
for file in pathlib.Path("/volume").glob("opensandbox.db*"):
    shutil.copyfile(file, pathlib.Path("/tmp") / file.name)
db=sqlite3.connect("file:/tmp/opensandbox.db?mode=rw", uri=True)
for snapshot,state in db.execute("SELECT id,state FROM snapshots ORDER BY id"):
    if state == "Failed":
        continue
    if state != "Ready" or str(uuid.UUID(snapshot)) != snapshot:
        raise SystemExit("Reconcile pending or invalid snapshots before backup")
    print(snapshot)
' > "$dir/snapshots"
  sql "SELECT checkpoint->>'reference' FROM app.tasks WHERE checkpoint->>'kind'='native'" > "$dir/selected-native"
  while IFS= read -r ref; do
    grep -Fxq "$ref" "$dir/snapshots" || fail 'A selected native snapshot is absent from the metadata store'
  done < "$dir/selected-native"
  sql "SELECT checkpoint->>'reference' FROM app.tasks WHERE checkpoint->>'kind'='local'" > "$dir/selected-local"
  while IFS= read -r ref; do
    case "$ref" in ''|*[!0-9a-f]*) fail 'Invalid archive reference';; esac
    [ "${#ref}" = 64 ] || fail 'Invalid archive digest'
    found=$(volume "$control" ro sha256sum "/volume/archives/$ref" < /dev/null)
    [ "${found%% *}" = "$ref" ] || fail 'Selected local archive digest mismatch'
  done < "$dir/selected-local"
  docker compose exec -T postgres pg_dump -Fc --no-owner --no-privileges -U harness harness > "$dir/harness.dump"
  volume "$metadata" ro tar -C /volume -cf - . > "$dir/lifecycle.tar"
  volume "$control" ro tar -C /volume -cf - . > "$dir/control.tar"
  set --
  while IFS= read -r ref; do set -- "$@" "opensandbox-snapshots:$ref"; done < "$dir/snapshots"
  if [ "$#" -gt 0 ]; then docker image save -o "$dir/images.tar" "$@"; fi
  (cd "$dir" && sha256sum ./* > SHA256SUMS)
else
  (cd "$dir" && sha256sum -c SHA256SUMS)
  [ "$(sql "SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg_%'")" = 0 ] || fail 'Restore requires a fresh database'
  [ "$(sql "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace")" = 0 ] || fail 'Restore requires an empty public schema'
  for name in "$metadata" "$control"; do
    [ -z "$(volume "$name" ro ls -A /volume)" ] || fail 'Restore requires empty lifecycle and control volumes'
  done
  while IFS= read -r ref; do
    if docker image inspect "opensandbox-snapshots:$ref" >/dev/null 2>&1; then fail 'Snapshot tag already exists on target host'; fi
  done < "$dir/snapshots"
  if [ -s "$dir/snapshots" ]; then docker image load -i "$dir/images.tar"; fi
  volume "$metadata" rw tar -C /volume -xpf - < "$dir/lifecycle.tar"
  volume "$control" rw tar -C /volume -xpf - < "$dir/control.tar"
  docker compose exec -T postgres pg_restore --single-transaction --exit-on-error --no-owner --no-privileges -U harness -d harness < "$dir/harness.dump"
fi
