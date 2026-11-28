import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

export interface ExecdRoute {
  base: string;
  headers: Record<string, string>;
}

export async function requestSession(route: ExecdRoute, previous?: string | null): Promise<string> {
  // Only the readiness read is retried. Repeating POST after a dropped response
  // could allocate a second session whose identity was never recorded.
  const deadline = Date.now() + 25_000;
  for (;;) {
    const health = await fetch(route.base + "/ping", { headers: route.headers, redirect: "error", signal: AbortSignal.timeout(2000) })
      .catch(() => null);
    await health?.body?.cancel();
    if (health?.ok) break;
    if ((health && ![502, 503, 504].includes(health.status)) || Date.now() >= deadline) {
      throw new Error("Private execd is unavailable: " + (health?.status ?? "connection failed"));
    }
    await sleep(125);
  }
  if (previous) await deleteSession(route, previous);
  const response = await fetch(route.base + "/pty", {
    method: "POST",
    headers: { ...route.headers, "content-type": "application/json" },
    body: JSON.stringify({ cwd: "/workspace" }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`execd PTY creation returned HTTP ${response.status}`);
  const { session_id } = await response.json() as { session_id?: string };
  if (!session_id || !/^[a-zA-Z0-9_-]{1,100}$/.test(session_id)) throw new Error("Invalid execd PTY identity");
  return session_id;
}

export async function deleteSession(route: ExecdRoute, id: string): Promise<void> {
  const response = await fetch(route.base + "/pty/" + encodeURIComponent(id), {
    method: "DELETE", headers: route.headers, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  if (!response.ok && response.status !== 404) throw new Error(`execd PTY deletion returned HTTP ${response.status}`);
}

export async function pipeCommand(route: ExecdRoute, id: string) {
  // Pi starts the command with its own handshake token. Keep endpoint credentials
  // out of argv, process logs and the environment inherited by sandbox commands.
  const dir = await mkdtemp(join(tmpdir(), "cah-pipe-"));
  const config = join(dir, "route.json");
  try {
    await writeFile(config, JSON.stringify({ route, id }), { mode: 0o600 });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    argv: [process.execPath, fileURLToPath(import.meta.url), "--pipe", config],
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function bridge(config: string, token: string): Promise<void> {
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error("Invalid Pi handshake token");
  const { route, id } = JSON.parse(await readFile(config, "utf8")) as { route: ExecdRoute; id: string };
  await rm(config);
  const url = new URL(route.base + "/pty/" + encodeURIComponent(id) + "/ws?pty=0");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: route.headers, handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 8 << 20 });
  let attached = false;
  let blocked = 0;
  let exited = false;
  const send = (chunk: Buffer) => new Promise<void>((resolve, reject) =>
    socket.send(Buffer.concat([Buffer.from([0]), chunk]), error => error ? reject(error) : resolve()));
  async function input() {
    // Only the Pi-generated hex is interpolated. The agent cannot choose a
    // command, user, executable or environment before the privilege drop.
    const command = "exec /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs " +
      "/usr/bin/env -i HOME=/home/node USER=node LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin " +
      "/usr/local/bin/pi-env serve --token " + token + "\n";
    await send(Buffer.from(command));
    for await (const chunk of process.stdin) await send(Buffer.from(chunk));
    socket.close();
  }
  socket.on("message", (data, binary) => {
    try {
      const frame = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (!binary) {
        const control = JSON.parse(frame.toString());
        if (control.type === "connected" && !attached && control.session_id === id &&
            control.mode === "pipe" && control.role === "holder") {
          attached = true;
          void input().catch(() => socket.terminate());
        } else if (control.type === "exit") {
          exited = control.exit_code === 0;
          socket.close();
        } else if (control.type !== "pong") {
          socket.terminate();
        }
        return;
      }
      if (!attached || !frame.length || (frame[0] !== 1 && frame[0] !== 2)) {
        socket.terminate();
        return;
      }
      const output = frame[0] === 1 ? process.stdout : process.stderr;
      if (!output.write(frame.subarray(1))) {
        socket.pause();
        blocked++;
        output.once("drain", () => { if (--blocked === 0) socket.resume(); });
      }
    } catch {
      socket.terminate();
    }
  });
  try {
    await once(socket, "close");
  } finally {
    process.stdin.destroy();
    socket.terminate();
  }
  if (!exited) throw new Error("OpenSandbox pipe closed");
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--pipe") {
  if (process.argv[4] !== "serve" || process.argv[5] !== "--token") process.exitCode = 1;
  else await bridge(process.argv[3], process.argv[6]).catch(() => { process.exitCode = 1; });
}
