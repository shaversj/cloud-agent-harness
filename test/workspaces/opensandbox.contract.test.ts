import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { createWriteTool } from "@earendil-works/pi-durable/tools";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { OpenSandboxWorkspace } from "../../src/workspaces/opensandbox.ts";
import { deleteSession } from "../../src/workspaces/execd-pipe.ts";
import { fixture, live, shell } from "./fixture.ts";

describe.skipIf(!live)("real OpenSandbox 1.2.1 Docker and Pi 1.7.0", () => {
  let f: ReturnType<typeof fixture>;
  let sandboxId: string;
  let pipe: Awaited<ReturnType<OpenSandboxWorkspace["connect"]>>;
  beforeAll(async () => {
    f = fixture();
    sandboxId = await f.provider.provision(f.identity());
    pipe = await f.provider.connect(sandboxId);
  }, 120_000);
  afterAll(async () => {
    try { await pipe?.close(); } finally { if (sandboxId) await f.provider.destroy(sandboxId); }
  }, 120_000);

  registerEnvConformance({ describe, it, expect }, "published ExecutionEnv cases", async use => {
    const cwd = "/workspace/" + randomUUID();
    await shell(pipe.env, ["mkdir", cwd]);
    const env = new RemoteExecutionEnv({ connection: pipe.connection, cwd, id: sandboxId });
    try { await use(env); } finally { await shell(pipe.env, ["rm", "-rf", "--", cwd]); }
  }, { listFiles: true });

  it("runs a Durable write and an exact 4 MiB binary round trip, with separate output streams", async () => {
    const tool = createWriteTool();
    const api = { env: pipe.env } as unknown as ToolExecutionApi;
    const written = await tool.execute({ path: "durable.txt", content: "typed bytes" }, api, ctx);
    expect(written.isError).not.toBe(true);
    expect(getOrThrow(await pipe.env.readTextFile("durable.txt", ctx))).toBe("typed bytes");
    const bytes = randomBytes(4 * 1024 * 1024);
    getOrThrow(await pipe.env.writeFile("binary", bytes, ctx));
    expect(Buffer.from(getOrThrow(await pipe.env.readBinaryFile("binary", ctx))).equals(bytes)).toBe(true);
    expect(await shell(pipe.env, "printf out; printf err >&2")).toEqual({ stdout: "out", stderr: "err" });
  }, 30_000);

  it("requires the scoped data-plane credential and runs Pi as the task user", async () => {
    const route = await f.provider.route(sandboxId);
    const res = await fetch(route.base + "/pty/unallocated", { headers: { "x-execd-access-token": "expired" } });
    expect([401, 403]).toContain(res.status);
    expect((await shell(pipe.env, "id -u")).stdout.trim()).toBe("1000");
    expect((await shell(pipe.env, "env")).stdout).not.toMatch(/EXECD_ACCESS_TOKEN|OPEN_SANDBOX_API_KEY|MINIMAX_API_KEY|GITHUB_TOKEN/);
  });

  it("contains files and peer network services within each task", async () => {
    const other = await f.provider.provision(f.identity(2));
    try {
      const peer = await f.provider.connect(other);
      try {
        expect(getOrThrow(await peer.env.exists("durable.txt", ctx))).toBe(false);
        const address = (await shell(pipe.env, "hostname -i")).stdout.trim().split(/\s+/)[0];
        const service = pipe.env.exec(["/usr/local/bin/node", "-e", [
          "const s=require('node:net').createServer(c=>c.end());",
          "s.listen(0,'0.0.0.0',()=>require('node:fs').writeFileSync('service-port',String(s.address().port)));",
          "setTimeout(()=>s.close(),4500);",
        ].join("")], {}, ctx);
        try {
          for (let n = 0; n < 80 && !getOrThrow(await pipe.env.exists("service-port", ctx)); n++)
            await new Promise(resolve => setTimeout(resolve, 25));
          const port = getOrThrow(await pipe.env.readTextFile("service-port", ctx));
          const dial = (host: string, targetPort: string) => ["/usr/bin/python3", "-Ic",
            "import socket,sys; s=socket.socket();s.settimeout(1);print(s.connect_ex((sys.argv[1],int(sys.argv[2]))))",host,targetPort];
          expect((await shell(pipe.env, dial("127.0.0.1", port))).stdout.trim()).toBe("0");
          for (const target of [port, "44772"]) expect((await shell(peer.env, dial(address, target))).stdout.trim()).not.toBe("0");
        } finally { await service; }
      } finally { await peer.close(); }
    } finally { await f.provider.destroy(other); }
  }, 90_000);

  it("permits an approved dependency registry while preserving the default network deny", async () => {
    const allowed = fixture(["registry.npmjs.org"]);
    const id = await allowed.provider.provision(allowed.identity());
    try {
      const handle = await allowed.provider.connect(id);
      try {
        const command = ["/usr/local/bin/node", "-e",
          "fetch('https://registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status)).catch(()=>console.log('denied'))"];
        expect((await shell(handle.env, command)).stdout.trim()).toBe("200");
        expect((await shell(pipe.env, command)).stdout.trim()).toBe("denied");
      } finally { await handle.close(); }
    } finally { await allowed.provider.destroy(id); }
  }, 45_000);

  it("refuses to acknowledge a checkout while another task process remains live", async () => {
    const pending = pipe.env.exec("touch started && sleep 2", {}, ctx);
    for (let n = 0; n < 80 && !getOrThrow(await pipe.env.exists("started", ctx)); n++)
      await new Promise(resolve => setTimeout(resolve, 25));
    await expect(f.provider.digest(pipe.env)).rejects.toThrow("task process is still running");
    expect(getOrThrow(await pending).exitCode).toBe(0);
    await expect(f.provider.digest(pipe.env)).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it("fences lost pipes and starts a fresh handshake on an explicit reconnect", async () => {
    const old = f.sessions.get(sandboxId)!;
    const route = await f.provider.route(sandboxId);
    await deleteSession(route, old);
    expect((await pipe.env.readTextFile("durable.txt", ctx)).ok).toBe(false);
    await pipe.close();
    pipe = await f.provider.connect(sandboxId);
    expect(f.sessions.get(sandboxId)).not.toBe(old);
    expect(getOrThrow(await pipe.env.readTextFile("durable.txt", ctx))).toBe("typed bytes");
  }, 20_000);
});
