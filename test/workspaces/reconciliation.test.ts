import { expect, it, vi } from "vitest";
import type { Sandboxes } from "@alibaba-group/opensandbox";
import { OpenSandboxWorkspace } from "../../src/workspaces/opensandbox.ts";

const cfg = { apiKey: "unit-fixture", url: "http://127.0.0.1", image: "sha256:" + "1".repeat(64) };
const journal = { async readSession() { return null; }, async recordSession() {} };
const identity = { taskId: "task", attempt: "attempt", generation: 1 };
const info = { id: "first", name: "checkpoint-operation", sandboxId: "source", status: { state: "Ready" } };

it("quarantines ambiguous exact matches on later pages", async () => {
  const provider = new OpenSandboxWorkspace(cfg, journal, {
    async listSnapshots({ page }: { page: number }) {
      return { items: [page === 1 ? info : { ...info, id: "second" }], pagination: { page, hasNextPage: page === 1 } };
    },
    async listSandboxes({ page }: { page: number }) {
      return { items: [{ id: String(page), metadata: { harness: "cloud-agent", task: "task", attempt: "attempt", generation: "1" } }],
        pagination: { page, hasNextPage: page === 1 } };
    },
  } as unknown as Sandboxes);
  await expect(provider.reconcileSnapshot("source", "operation")).rejects.toThrow("Multiple snapshots");
  await expect(provider.reconcileProvision(identity)).rejects.toThrow("Multiple sandboxes");
});

it("keeps an inconclusive write unresolved and refuses asynchronous provider failure", async () => {
  const createSnapshot = vi.fn();
  const listSnapshots = vi.fn().mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [{ ...info, status: { state: "Creating" } }] });
  const provider = new OpenSandboxWorkspace(cfg, journal, {
    createSnapshot, listSnapshots,
    async getSnapshot() { return { ...info, status: { state: "Failed" } }; },
  } as unknown as Sandboxes);
  await expect(provider.capture("source", "operation", "0".repeat(64), identity, false)).rejects.toThrow("unresolved");
  await expect(provider.capture("source", "operation", "0".repeat(64), identity, false)).rejects.toThrow("Failed");
  expect(createSnapshot).not.toHaveBeenCalled();
});

it("can dispose of an expired provision while refusing to attach to it", async () => {
  const entry = { id: "expired", image: { uri: cfg.image }, expiresAt: new Date(0),
    metadata: { harness: "cloud-agent", task: identity.taskId, attempt: identity.attempt, generation: "1" } };
  const provider = new OpenSandboxWorkspace(cfg, journal, {
    listSandboxes: async () => ({items: [entry]}),
  } as unknown as Sandboxes);
  await expect(provider.reconcileProvision(identity)).rejects.toThrow("expiration mismatch");
  expect(await provider.reconcileProvision(identity, undefined, "cleanup")).toEqual(entry);
});

it("reapplies the operator's exact dependency host allowlist on creation and restore", async () => {
  const createSandbox = vi.fn().mockResolvedValue({ id: "sandbox" });
  const provider = new OpenSandboxWorkspace({ ...cfg, dependencyHosts: ["registry.npmjs.org"] }, journal, { createSandbox } as unknown as Sandboxes);
  await provider.provision(identity);
  await provider.provision(identity, "snapshot-id");
  for (const [request] of createSandbox.mock.calls) expect(request.networkPolicy).toEqual({
    defaultAction: "deny", egress: [{ action: "allow", target: "registry.npmjs.org" }],
  });
  expect(() => new OpenSandboxWorkspace({ ...cfg, dependencyHosts: ["*.internal"] }, journal)).toThrow("exact DNS");
});
