import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Database } from "../../src/store/db.ts";
import { PostgresStorage } from "../../src/store/pi-postgres.ts";

const url = process.env.DATABASE_URL;
let db: Database;
beforeAll(async () => {
  if (!url) throw new Error("DATABASE_URL must point to a disposable PostgreSQL 19 database");
  db = await Database.open(url);
  const version = await db.transaction((client) => client.query("SHOW server_version_num"));
  expect(Math.trunc(Number(version.rows[0].server_version_num) / 10000)).toBe(19);
});
afterAll(async () => { await db?.close(); });

registerStorageConformance({ describe, expect, it }, "PostgreSQL storage", async (use) => {
  const storage = await PostgresStorage.open(db, randomUUID());
  try {
    await use(storage);
  } finally {
    await storage.close(context);
  }
});

it("reopens the task's own root and never reuses an unused minted ID", async () => {
  const taskId = randomUUID();
  const first = await PostgresStorage.open(db, taskId);
  const other = await PostgresStorage.open(db, randomUUID());
  const root = { id: ROOT_CONVERSATION_ID };
  await first.commit([[{ type: "conversation", value: root }]], () => {}, context);
  const reserved = await first.mintId();
  expect(await other.conversation(root.id, context)).toBeUndefined();
  await first.close(context);
  const reopened = await PostgresStorage.open(db, taskId);
  try {
    expect(await reopened.conversation(root.id, context)).toEqual(root);
    expect(await reopened.mintId()).toBeGreaterThan(reserved);
  } finally {
    await reopened.close(context);
    await other.close(context);
  }
});

it("fences a second database owner and overlapping task sessions", async () => {
  await expect(Database.open(url!)).rejects.toThrow("active owner");
  const task = randomUUID();
  const storage = await PostgresStorage.open(db, task);
  try {
    await expect(PostgresStorage.open(db, task)).rejects.toThrow("already open");
  } finally {
    await storage.close();
  }
});

it("preserves a paged scan across reopen and rejects a cursor from another task", async () => {
  const task = randomUUID();
  const storage = await PostgresStorage.open(db, task);
  const other = await PostgresStorage.open(db, randomUUID());
  const ids = [ROOT_CONVERSATION_ID, await storage.mintId<ConversationId>()];
  await storage.commit([ids.map((id) => ({ type: "conversation", value: { id } }))], () => {}, context);
  const first = await storage.scanConversations({}, 1, undefined, context);
  await storage.close();
  const reopened = await PostgresStorage.open(db, task);
  try {
    expect((await reopened.scanConversations({}, 1, first.next, context)).items).toEqual([{ id: ids[1] }]);
    await expect(other.scanConversations({}, 1, first.next, context)).rejects.toThrow("task cursor");
  } finally {
    await Promise.all([reopened.close(), other.close()]);
  }
});

it("loses the COMMIT reply on the wire and reconciles the already-stored batch on takeover", async () => {
  await db.close();
  const target = new URL(url!);
  let dropCommitReply = false;
  const proxy = createServer((downstream) => {
    const upstream = createConnection(Number(target.port || 5432), target.hostname);
    downstream.pipe(upstream);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.on("close", () => upstream.destroy());
    upstream.on("close", () => downstream.destroy());
    let buffered = Buffer.alloc(0);
    upstream.on("data", (data: Buffer) => {
      buffered = Buffer.concat([buffered, data]);
      // PostgreSQL's server messages have a one-byte type followed by a four-byte length.
      while (buffered.length >= 5) {
        const end = 1 + buffered.readUInt32BE(1);
        if (buffered.length < end) break;
        const frame = buffered.subarray(0, end);
        buffered = buffered.subarray(end);
        if (dropCommitReply && frame[0] === 67 && frame.toString("ascii", 5) === "COMMIT\0") {
          upstream.destroy();
          downstream.destroy();
          return;
        }
        downstream.write(frame);
      }
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const viaProxy = new URL(target);
  viaProxy.hostname = "127.0.0.1";
  viaProxy.port = String((proxy.address() as AddressInfo).port);
  viaProxy.searchParams.set("sslmode", "disable"); // The disposable local cluster uses plaintext protocol.
  const task = randomUUID();
  const receipts: number[] = [];
  try {
    db = await Database.open(viaProxy.toString());
    const storage = await PostgresStorage.open(db, task);
    dropCommitReply = true;
    const commit = storage.commit([[{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }]],
      (index) => receipts.push(index), context);
    const readDuringCommit = storage.conversation(ROOT_CONVERSATION_ID, context);
    await Promise.all([expect(commit).rejects.toThrow("reconcile"), expect(readDuringCommit).rejects.toThrow()]);
    expect(db.signal.aborted).toBe(true);
    expect(receipts).toEqual([]);
    await expect(storage.conversation(ROOT_CONVERSATION_ID, context)).rejects.toThrow();
    await storage.close();
    await db.close();

    // Closing the socket releases the old backend's session lock asynchronously.
    await vi.waitFor(async () => { db = await Database.open(url!); });
    const takeover = await PostgresStorage.open(db, task);
    try {
      expect(await takeover.conversation(ROOT_CONVERSATION_ID, context)).toEqual({ id: ROOT_CONVERSATION_ID });
    } finally {
      await takeover.close();
    }
  } finally {
    await db.close();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
