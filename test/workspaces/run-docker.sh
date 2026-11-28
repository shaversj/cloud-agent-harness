#!/bin/sh
# Run from the repository after npm ci. Arguments may name additional Vitest files.
set -eu
cd "$(dirname "$0")/../.."
suite() {
  node_modules/.bin/vitest run --silent=false --reporter=verbose test/workspaces/opensandbox.contract.test.ts \
    test/workspaces/reconciliation.test.ts test/recovery/sandbox-loss.test.ts "$@"
}
if [ -n "${OPEN_SANDBOX_URL:-}" ]; then
  : "${OPEN_SANDBOX_API_KEY:?Set the configured provider credential}"
  : "${OPEN_SANDBOX_IMAGE:?Set the immutable workload image}"
  suite "$@"
  exit
fi
server=opensandbox/server@sha256:07f9b39adb8cadf68357dd1b86367068210e960fc4cb50e11b75176387557ea7
# Server startup scans daemon-wide labels and removes egress sidecars without
# main containers. A second server can interrupt another server's in-flight create.
if [ -n "$(docker ps -q --filter "ancestor=$server")" ] ||
   [ -n "$(docker ps -a -q --filter label=opensandbox.io/id)" ] ||
   docker ps --format '{{.Image}} {{.Command}}' | grep -Eq 'opensandbox/server|opensandbox-server'; then
  echo "Docker already hosts OpenSandbox. Supply OPEN_SANDBOX_URL, OPEN_SANDBOX_API_KEY and OPEN_SANDBOX_IMAGE or use a dedicated Docker daemon." >&2
  exit 1
fi
run=$(node -p 'require("node:crypto").randomUUID().slice(0,12)')
name="cah-provider-$run"
tmp=$(mktemp -d)
chmod 700 "$tmp"
export SANDBOX_TEST_PREFIX="$run"
export OPEN_SANDBOX_API_KEY=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
umask 077
echo "OPENSANDBOX_SERVER_API_KEY=$OPEN_SANDBOX_API_KEY" > "$tmp/server.env"
cleanup() {
  status=$?
  trap - EXIT
  set +e
  if [ -n "${OPEN_SANDBOX_URL:-}" ] && [ -n "${OPEN_SANDBOX_IMAGE:-}" ]; then
    # Teardown is scoped to the test-run identifier, including lost verifier replies.
    node --input-type=module <<'JS'
import { OpenSandboxWorkspace } from "./src/workspaces/opensandbox.ts";
const p = new OpenSandboxWorkspace({url:process.env.OPEN_SANDBOX_URL,apiKey:process.env.OPEN_SANDBOX_API_KEY,image:process.env.OPEN_SANDBOX_IMAGE},
  {async readSession(){return null},async recordSession(){}});
const prefix = process.env.SANDBOX_TEST_PREFIX;
async function list(fetchPage) {
  const items=[];
  for(let page=1;;page++){
    const r=await fetchPage(page);
    items.push(...r.items);
    if(!r.pagination?.hasNextPage)return items;
  }
}
for (const s of await list(page=>p.api.listSandboxes({metadata:{harness:"cloud-agent"},page})))
  if(s.metadata?.task?.startsWith("test-"+prefix+"-")) await p.destroy(s.id);
for (const s of await list(page=>p.api.listSnapshots({page})))
  if(s.name?.startsWith("checkpoint-"+prefix+"-")) await p.deleteSnapshot(s.id);
JS
    [ "$?" -eq 0 ] || status=1
  fi
  docker rm -fv "$name" >/dev/null 2>&1 || :
  docker volume rm "$name-store" >/dev/null 2>&1 || :
  docker image rm "$name:test" >/dev/null 2>&1 || :
  if [ -s "$tmp/guard.id" ]; then docker rm "$(cat "$tmp/guard.id")" >/dev/null || status=1; fi
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# An atomic Docker name reservation also excludes another invocation that
# passed the inventory check concurrently, including clients on another host.
docker create --network none --name cah-lifecycle-probe-lock --cidfile "$tmp/guard.id" "$server" --help >/dev/null
docker build -f images/workspace/Dockerfile -t "$name:test" .
export OPEN_SANDBOX_IMAGE=$(docker image inspect "$name:test" --format '{{.Id}}')
case "$(docker info --format '{{.OperatingSystem}}')" in
  *"Docker Desktop"*)
    cp config/opensandbox.example.toml "$tmp/config.toml"
    docker run -d --name "$name" --env-file "$tmp/server.env" -p 127.0.0.1::8080 \
      -v /var/run/docker.sock:/var/run/docker.sock -v "$tmp/config.toml:/etc/opensandbox/config.toml:ro" -v "$name-store:/data" "$server"
    export OPEN_SANDBOX_URL="http://$(docker port "$name" 8080/tcp)"
    ;;
  *)
    port=$(node --input-type=module -e 'import net from "node:net";const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
    sed -e 's/host = "0.0.0.0"/host = "127.0.0.1"/' -e "s/port = 8080/port = $port/" \
      -e 's/"host.docker.internal"/"127.0.0.1"/' config/opensandbox.example.toml > "$tmp/config.toml"
    docker run -d --name "$name" --network host --env-file "$tmp/server.env" \
      -v /var/run/docker.sock:/var/run/docker.sock -v "$tmp/config.toml:/etc/opensandbox/config.toml:ro" -v "$name-store:/data" "$server"
    export OPEN_SANDBOX_URL="http://127.0.0.1:$port"
    ;;
esac
n=0
until curl -fsS "$OPEN_SANDBOX_URL/health" >/dev/null 2>&1; do
  n=$((n+1)); [ "$n" -lt 100 ] || { echo "Lifecycle server failed readiness" >&2; exit 1; }
  sleep .2
done
suite "$@"
