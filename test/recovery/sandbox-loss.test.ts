import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { VerificationState } from "../../src/workspaces/opensandbox.ts";
import { fixture, live, shell, testOperation } from "../workspaces/fixture.ts";

describe.skipIf(!live)("OpenSandbox native Docker snapshots", () => {
  it("recovers the verified Git index and dirty files after loss during a later mutation", async () => {
    const { provider, identity } = fixture();
    const source = await provider.provision(identity());
    const snapshots: string[] = [];
    let attached = await provider.connect(source);
    let sourceGone = false;
    const expectedGit = "git rev-parse HEAD; git status --short --ignored; git ls-files -s";
    try {
      await shell(attached.env, `
set -eu
git init -q
git config user.email fixture@example.invalid
git config user.name Fixture
printf 'baseline' > binary
printf 'delete' > deleted
printf 'ignored.txt\\n' > .gitignore
git add . && git commit -qm baseline`);
      const base = await provider.capture(source, testOperation(), await provider.digest(attached.env), identity());
      snapshots.push(base.snapshotId);
      await shell(attached.env, `
set -eu
printf 'unpublished' > committed
git add committed && git commit -qm unpublished
printf '\\000\\377stage' > binary
git add binary
printf '\\000\\376unstaged' > binary
rm deleted
printf 'needed' > ignored.txt
printf 'new' > untracked
ln -s untracked link
printf '#!/bin/sh\\nexit 0\\n' > executable && chmod 755 executable
printf mount > /home/node/.cache/sentinel`);
      const git = (await shell(attached.env, expectedGit)).stdout;
      const digest = await provider.digest(attached.env);
      const originalRoute = await provider.route(source);
      const operation = testOperation();
      const start = performance.now();
      const capture = await provider.capture(source, operation, digest, identity());
      const captureMs = Math.round(performance.now() - start);
      snapshots.push(capture.snapshotId);
      expect((await provider.reconcileSnapshot(source, operation))?.id).toBe(capture.snapshotId);
      // Start a later tool and remove its entire sandbox before it can finish.
      const interrupted = attached.env.exec("printf PARTIAL > untracked; sleep 30", {}, ctx);
      for (let n = 0; n < 80; n++) {
        if (getOrThrow(await attached.env.readTextFile("untracked", ctx)) === "PARTIAL") break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(getOrThrow(await attached.env.readTextFile("untracked", ctx))).toBe("PARTIAL");
      await provider.destroy(source);
      sourceGone = true;
      expect((await interrupted).ok).toBe(false);
      await attached.close();
      const restoreStart = performance.now();
      const restored = await provider.restore(identity(2), capture.snapshotId, digest);
      try {
        const replacementRoute = await provider.route(restored.sandboxId);
        const stale = await fetch(replacementRoute.base + "/pty/unallocated", { headers: originalRoute.headers });
        expect([401, 403]).toContain(stale.status);
        expect((await provider.digest(restored.env))).toBe(digest);
        expect((await shell(restored.env, expectedGit)).stdout).toBe(git);
        expect(getOrThrow(await restored.env.readTextFile("ignored.txt", ctx))).toBe("needed");
        expect(getOrThrow(await restored.env.readTextFile("untracked", ctx))).toBe("new");
        expect(getOrThrow(await restored.env.exists("/home/node/.cache/sentinel", ctx))).toBe(false);
        console.log("Verified native Docker checkpoint", { snapshotId: capture.snapshotId, digest, captureMs: capture.captureMs, verifyMs: capture.verifyMs, captureAndVerifyMs: captureMs,
          restoreAndInspectMs: Math.round(performance.now() - restoreStart) });
      } finally { try { await restored.close(); } finally { await provider.destroy(restored.sandboxId); } }
    } finally {
      if (!sourceGone) { try { await attached.close(); } finally { await provider.destroy(source); } }
      for (const id of snapshots.reverse()) await provider.deleteSnapshot(id);
    }
  }, 240_000);

  it("reconciles dropped responses, an interrupted verification, and loss before catalog acknowledgement", async () => {
    const { provider, identity } = fixture();
    const attempt = identity();
    const create = provider.api.createSandbox.bind(provider.api);
    const droppedCreate = vi.spyOn(provider.api, "createSandbox").mockImplementationOnce(async request => {
      await create(request);
      throw new Error("simulated dropped lifecycle create reply");
    });
    const source = await provider.provision(attempt);
    expect(droppedCreate).toHaveBeenCalledTimes(1);
    droppedCreate.mockRestore();
    let snapshotId = "";
    let pipe = await provider.connect(source);
    const operation = testOperation(), verifier = identity();
    let state: VerificationState = {};
    const journal = { get state() { return state; }, async save(next: VerificationState) { state = next; } };
    try {
      const digest = await provider.digest(pipe.env);
      const startSnapshot = provider.api.createSnapshot.bind(provider.api);
      const droppedSnapshot = vi.spyOn(provider.api, "createSnapshot").mockImplementationOnce(async (id, request) => {
        const accepted = await startSnapshot(id, request);
        snapshotId = accepted.id;
        throw new Error("simulated dropped snapshot create reply");
      });
      await expect(provider.capture(source, operation, digest, verifier, true, {
        async save() { throw new Error("simulated process loss before verifier create"); },
      })).rejects.toThrow("process loss");
      expect(droppedSnapshot).toHaveBeenCalledTimes(1);
      droppedSnapshot.mockRestore();
      const lostVerifier = vi.spyOn(provider.api, "createSandbox").mockImplementationOnce(async request => {
        await create(request);
        throw new Error("simulated dropped verifier creation reply");
      });
      await expect(provider.capture(source, operation, digest, verifier, false, {
        get state() { return state; },
        async save(next) {
          if (next.verified) throw new Error("simulated loss while recording verification");
          state = next;
        },
      })).rejects.toThrow("loss while recording verification");
      expect((await provider.reconcileProvision(verifier, snapshotId))?.id).toBeTruthy();
      const verified = await provider.capture(source, operation, digest, verifier, false, journal);
      expect(lostVerifier).toHaveBeenCalledTimes(1);
      lostVerifier.mockRestore();
      expect(verified.snapshotId).toBe(snapshotId);
      expect(state.verified?.digest).toBe(digest);
      await pipe.close();
      await provider.destroy(source);
      // The new catalog owner can select the already verified snapshot after losing its source.
      await expect(provider.capture(source, operation, digest, verifier, false, journal)).resolves.toMatchObject({ snapshotId, digest });
      await expect(provider.restore(identity(2), snapshotId, "0".repeat(64))).rejects.toThrow("digest mismatch");
      await provider.deleteSnapshot(snapshotId);
      await expect(provider.restore(identity(3), snapshotId, digest)).rejects.toThrow();
    } finally {
      try { await pipe.close(); } finally { await provider.destroy(source); }
      if (snapshotId) await provider.deleteSnapshot(snapshotId);
    }
  }, 180_000);
});
