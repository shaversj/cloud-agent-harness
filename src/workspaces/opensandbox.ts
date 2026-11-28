import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConnectionConfig, createDefaultAdapterFactory, SandboxApiException,
} from "@alibaba-group/opensandbox";
import type { SandboxInfo, Sandboxes, SnapshotInfo } from "@alibaba-group/opensandbox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { deleteSession, pipeCommand, requestSession } from "./execd-pipe.ts";
import type { ExecdRoute } from "./execd-pipe.ts";

export interface SandboxIdentity { taskId: string; generation: number; attempt: string }
export interface SessionJournal {
  recordSession(sandboxId: string, sessionId: string | null): Promise<void>;
  readSession(sandboxId: string): Promise<string | null>;
}
export interface VerificationState {
  started?: boolean;
  verified?: { sandboxId: string; snapshotId: string; digest: string };
}
export interface VerificationJournal {
  state?: VerificationState;
  save(state: VerificationState): Promise<void>;
}
export interface OpenSandboxConfig {
  url: string;
  apiKey: string;
  image: string;
  ttlSeconds?: number;
  privateEndpointHost?: string;
  /** Exact operator-approved dependency registry hostnames. Docker egress rules match hostnames across ports. */
  dependencyHosts?: readonly string[];
}

function metadata({ taskId, generation, attempt }: SandboxIdentity) {
  if (![taskId, attempt].every(value => /^[a-zA-Z0-9_-]{1,100}$/.test(value)) ||
      !Number.isSafeInteger(generation) || generation < 0) throw new Error("Invalid sandbox identity");
  return { harness: "cloud-agent", task: taskId, generation: String(generation), attempt };
}

async function listPages<T>(load: (page: number) => Promise<{ items: T[]; pagination?: { hasNextPage: boolean; page: number } }>) {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const result = await load(page);
    items.push(...result.items);
    if (!result.pagination?.hasNextPage) return items;
    if (result.pagination.page !== page) throw new Error("Provider returned inconsistent pagination");
  }
}

const missing = (error: unknown) => error instanceof SandboxApiException && error.statusCode === 404;
const requestTimeoutSeconds = 90;
const maxTtlSeconds = 86_400;
function validateDigest(value: string) {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid checkout digest");
}

export class OpenSandboxWorkspace {
  readonly config: OpenSandboxConfig;
  readonly journal: SessionJournal;
  readonly api: Sandboxes;
  constructor(config: OpenSandboxConfig, journal: SessionJournal, api?: Sandboxes) {
    if (!config.apiKey || !/^(?:sha256:|[^\s]+@sha256:)[0-9a-f]{64}$/.test(config.image)) {
      throw new Error("Configure a lifecycle API key and immutable workspace image digest");
    }
    const ttl = config.ttlSeconds ?? 1800;
    if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > maxTtlSeconds) throw new Error("Invalid sandbox TTL");
    if (config.dependencyHosts?.some(host => host.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host))) {
      throw new Error("Dependency egress requires exact DNS hostnames");
    }
    this.config = config;
    this.journal = journal;
    const connectionConfig = new ConnectionConfig({ domain: config.url, apiKey: config.apiKey, requestTimeoutSeconds });
    this.api = api ?? createDefaultAdapterFactory().createLifecycleStack({
      connectionConfig, lifecycleBaseUrl: connectionConfig.getBaseUrl(),
    }).sandboxes;
  }

  private token(identity: SandboxIdentity) {
    return createHmac("sha256", this.config.apiKey)
      .update(JSON.stringify(["execd-v1", ...Object.values(metadata(identity))])).digest("hex");
  }

  provisionCleanupDeadline(legacy = false) {
    // Older operation records did not capture the lease or the time of dispatch.
    const ttl = legacy ? maxTtlSeconds : (this.config.ttlSeconds ?? 1800);
    return Date.now() + (requestTimeoutSeconds + ttl) * 1000;
  }

  async reconcileProvision(identity: SandboxIdentity, snapshotId?: string, mode: "attach" | "cleanup" = "attach"): Promise<SandboxInfo | null> {
    const labels = metadata(identity);
    const all = await listPages(page => this.api.listSandboxes({ metadata: labels, page, pageSize: 100 }));
    const matches = all.filter(info => Object.entries(labels).every(([key, value]) => info.metadata?.[key] === value));
    if (matches.length > 1) throw new Error("Multiple sandboxes match the persisted provision attempt");
    const match = matches[0];
    if (match && (match.snapshotId !== snapshotId || (!snapshotId && match.image?.uri !== this.config.image) ||
        !match.expiresAt || (mode === "attach" && match.expiresAt.getTime() <= Date.now()))) throw new Error("Sandbox identity or expiration mismatch");
    return match ?? null;
  }

  async provision(identity: SandboxIdentity, snapshotId?: string): Promise<string> {
    const labels = metadata(identity);
    try {
      const result = await this.api.createSandbox({
        ...(snapshotId ? { snapshotId } : { image: { uri: this.config.image } }),
        entrypoint: ["/bin/sleep", "infinity"],
        metadata: labels,
        timeout: this.config.ttlSeconds ?? 1800,
        resourceLimits: { cpu: "1", memory: "768Mi" },
        networkPolicy: { defaultAction: "deny", egress: (this.config.dependencyHosts ?? []).map(target => ({ action: "allow", target })) },
        env: { EXECD_ACCESS_TOKEN: this.token(identity) },
      });
      return result.id;
    } catch (error) {
      if (error instanceof SandboxApiException && error.statusCode && error.statusCode < 500) throw error;
      const existing = await this.reconcileProvision(identity, snapshotId);
      if (existing) return existing.id;
      const reason = error instanceof SandboxApiException ? " Provider reported " + error.error.code + "." : "";
      throw new Error("Provision outcome unresolved." + reason + " Reconcile the persisted attempt before retrying.", { cause: error });
    }
  }

  async route(sandboxId: string): Promise<ExecdRoute> {
    const info = await this.api.getSandbox(sandboxId);
    const labels = info.metadata;
    if (labels?.harness !== "cloud-agent") throw new Error("Unexpected sandbox owner");
    const scoped = this.token({ taskId: labels.task, generation: Number(labels.generation), attempt: labels.attempt });
    const endpoint = await this.api.getSandboxEndpoint(sandboxId, 44772, false);
    const protocol = new URL(this.config.url).protocol;
    const url = new URL(endpoint.endpoint.includes("://") ? endpoint.endpoint : protocol + "//" + endpoint.endpoint);
    if (url.hostname !== (this.config.privateEndpointHost ?? "127.0.0.1") || url.username || url.password ||
        url.search || url.hash || url.protocol !== protocol) throw new Error("Unexpected private execd endpoint");
    const headers = new Headers(endpoint.headers);
    if (headers.has("open-sandbox-api-key") || [...headers.values()].some(value =>
      value === this.config.apiKey || value === "Bearer " + this.config.apiKey)) {
      throw new Error("Unexpected lifecycle credential on direct route");
    }
    if (headers.has("x-execd-access-token") && headers.get("x-execd-access-token") !== scoped) {
      throw new Error("Private execd credential does not match the provision attempt");
    }
    headers.set("X-EXECD-ACCESS-TOKEN", scoped);
    return { base: url.href.replace(/\/$/, ""), headers: Object.fromEntries(headers.entries()) };
  }

  async connect(sandboxId: string) {
    const route = await this.route(sandboxId);
    let sessionId: string | null = null;
    let command: Awaited<ReturnType<typeof pipeCommand>> | undefined;
    const connection = new Connection({ command: async () => {
      if (sessionId) throw new Error("Lost Pi transport. Fence the workspace before reconnecting.");
      sessionId = await requestSession(route, await this.journal.readSession(sandboxId));
      try {
        await this.journal.recordSession(sandboxId, sessionId);
      } catch (error) {
        await deleteSession(route, sessionId);
        throw error;
      }
      command = await pipeCommand(route, sessionId);
      return command.argv;
    } });
    const close = async () => {
      connection.close();
      try {
        if (sessionId && await this.journal.readSession(sandboxId) === sessionId) {
          const info = await this.api.getSandbox(sandboxId).catch(error => {
            if (missing(error)) return null;
            throw error;
          });
          // A paused container cannot answer execd. Keep its session identity
          // until reconnect deletes it or the owner destroys the generation.
          if (info && ["Paused", "Pausing"].includes(info.status.state)) return;
          if (info) await deleteSession(route, sessionId);
          await this.journal.recordSession(sandboxId, null);
        }
      } finally { await command?.cleanup(); }
    };
    try {
      await connection.info();
      return { connection, env: new RemoteExecutionEnv({ connection, id: sandboxId, cwd: "/workspace" }), close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async digest(env: RemoteExecutionEnv) {
    let output = "";
    const result = getOrThrow(await env.exec(["/usr/local/bin/checkout-digest"], {
      cwd: "/workspace", timeout: 120, onOutput: chunk => { output = (output + chunk).slice(-2048); },
    }, BACKGROUND_CONTEXT));
    if (result.exitCode !== 0) throw new Error("Unable to quiesce and digest the checkout: " + output.trim().slice(-300));
    const value = output.trim();
    validateDigest(value);
    return value;
  }

  async reconcileSnapshot(sandboxId: string, operationId: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(operationId)) throw new Error("Invalid snapshot operation ID");
    const name = "checkpoint-" + operationId;
    const all = await listPages(page => this.api.listSnapshots({ sandboxId, name, page, pageSize: 100 }));
    const matches = all.filter(snapshot => snapshot.sandboxId === sandboxId && snapshot.name === name);
    if (matches.length > 1) throw new Error("Multiple snapshots match the recorded operation");
    return matches[0] ?? null;
  }

  async restore(identity: SandboxIdentity, snapshotId: string, expectedDigest: string, fresh = true, retainVerifier = false) {
    validateDigest(expectedDigest);
    const existing = await this.reconcileProvision(identity, snapshotId);
    if (!existing && !fresh) throw new Error("Previous restore outcome unresolved");
    const sandboxId = existing?.id ?? await this.provision(identity, snapshotId);
    let attached: Awaited<ReturnType<OpenSandboxWorkspace["connect"]>> | undefined;
    let mismatch = false;
    try {
      attached = await this.connect(sandboxId);
      mismatch = await this.digest(attached.env) !== expectedDigest;
      if (mismatch) throw new Error("Restored checkout digest mismatch");
      return { sandboxId, ...attached };
    } catch (error) {
      try { await attached?.close(); } finally {
        if (!retainVerifier || mismatch) await this.destroy(sandboxId);
      }
      throw error;
    }
  }

  async capture(sandboxId: string, operationId: string, expectedDigest: string, verificationIdentity: SandboxIdentity, fresh = true, progress?: VerificationJournal) {
    const captureStart = performance.now();
    validateDigest(expectedDigest);
    let snapshot: SnapshotInfo | null = await this.reconcileSnapshot(sandboxId, operationId);
    if (!snapshot) {
      if (!fresh) throw new Error("Previous snapshot outcome unresolved");
      await this.api.pauseSandbox(sandboxId);
      try {
        snapshot = await this.api.createSnapshot(sandboxId, { name: "checkpoint-" + operationId });
      } catch (error) {
        snapshot = await this.reconcileSnapshot(sandboxId, operationId);
        if (!snapshot) throw new Error("Snapshot outcome unresolved", { cause: error });
      }
    }
    const deadline = Date.now() + 120_000;
    while (snapshot.status.state === "Creating" && Date.now() < deadline) {
      await sleep(250);
      snapshot = await this.api.getSnapshot(snapshot.id);
    }
    if (snapshot.status.state !== "Ready") throw new Error("Native snapshot did not reach Ready: " + snapshot.status.state);
    if (snapshot.sandboxId !== sandboxId || snapshot.name !== "checkpoint-" + operationId) throw new Error("Snapshot identity mismatch");
    const readyAt = performance.now();
    const previous = progress?.state?.verified;
    if (previous) {
      if (previous.snapshotId !== snapshot.id || previous.digest !== expectedDigest) {
        throw new Error("Recorded verifier belongs to a different checkpoint");
      }
      await this.destroy(previous.sandboxId);
    } else {
      // Commit the verifier attempt before sending create. A retry may adopt the
      // original sandbox, but cannot allocate a second one after an ambiguous reply.
      const canCreate = progress ? !progress.state?.started : fresh;
      if (canCreate) await progress?.save({ started: true });
      const verified = await this.restore(verificationIdentity, snapshot.id, expectedDigest, canCreate, Boolean(progress));
      try {
        await progress?.save({ started: true, verified: { sandboxId: verified.sandboxId, snapshotId: snapshot.id, digest: expectedDigest } });
      } catch (error) {
        // Reconciliation can re-hash this same verifier after an uncertain
        // database receipt. Destroying it here would lose the unique attempt.
        await verified.close();
        throw error;
      }
      try { await verified.close(); } finally { await this.destroy(verified.sandboxId); }
    }
    // A verified snapshot remains usable if its source was lost while the verifier ran.
    try {
      if ((await this.api.getSandbox(sandboxId)).status.state === "Paused") await this.api.resumeSandbox(sandboxId);
    } catch (error) { if (!missing(error)) throw error; }
    return { snapshotId: snapshot.id, digest: expectedDigest, sandboxId,
      captureMs: Math.round(readyAt - captureStart), verifyMs: Math.round(performance.now() - readyAt) };
  }

  async renew(sandboxId: string) {
    const expiresAt = new Date(Date.now() + (this.config.ttlSeconds ?? 1800) * 1000);
    await this.api.renewSandboxExpiration(sandboxId, { expiresAt: expiresAt.toISOString() });
  }

  async destroy(sandboxId: string) {
    try { await this.api.deleteSandbox(sandboxId); } catch (error) { if (!missing(error)) throw error; }
    for (let count = 0; count < 240; count++) {
      try { await this.api.getSandbox(sandboxId); } catch (error) {
        if (!missing(error)) throw error;
        await this.journal.recordSession(sandboxId, null);
        return;
      }
      await sleep(250);
    }
    throw new Error("Sandbox deletion has not been confirmed");
  }

  async deleteSnapshot(snapshotId: string) {
    try { await this.api.deleteSnapshot(snapshotId); } catch (error) { if (!missing(error)) throw error; }
    for (let count = 0; count < 240; count++) {
      try { await this.api.getSnapshot(snapshotId); } catch (error) { if (missing(error)) return; throw error; }
      await sleep(250);
    }
    throw new Error("Snapshot deletion has not been confirmed");
  }
}
