import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { OpenSandboxWorkspace } from "../../src/workspaces/opensandbox.ts";

export const live = Boolean(process.env.OPEN_SANDBOX_URL);
export const testOperation = () => [process.env.SANDBOX_TEST_PREFIX, randomUUID()].filter(Boolean).join("-");
export function fixture(dependencyHosts?: readonly string[]) {
  const sessions = new Map<string, string | null>();
  const provider = new OpenSandboxWorkspace({
    dependencyHosts, url: process.env.OPEN_SANDBOX_URL!, apiKey: process.env.OPEN_SANDBOX_API_KEY!,
    image: process.env.OPEN_SANDBOX_IMAGE!, privateEndpointHost: process.env.OPEN_SANDBOX_ENDPOINT_HOST, ttlSeconds: 900,
  }, {
    async readSession(id) { return sessions.get(id) ?? null; },
    async recordSession(id, session) { sessions.set(id, session); },
  });
  const taskId = "test-" + testOperation();
  const identity = (generation = 1) => ({ taskId, generation, attempt: randomUUID() });
  return { provider, identity, sessions };
}

export async function shell(env: RemoteExecutionEnv, command: string | string[]) {
  let stdout = "", stderr = "";
  const result = getOrThrow(await env.exec(command, { timeout: 20, onOutput: (chunk, _ctx, info) => {
    if (info.stream === "stdout") stdout += chunk;
    else stderr += chunk;
  } }, BACKGROUND_CONTEXT));
  if (result.exitCode) throw new Error(`Test command exited ${result.exitCode}: ${stderr.slice(-400)}`);
  return { stdout, stderr };
}
