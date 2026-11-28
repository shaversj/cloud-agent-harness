import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

// One control-plane owner per database. A dropped session releases this lock in PostgreSQL.
const ownerKey = "4924753714331179057";

export class Database {
  readonly #client: pg.Client;
  readonly #ownership = new AbortController();
  readonly signal = this.#ownership.signal;
  #pending: Promise<void> = Promise.resolve();
  #closing?: Promise<void>;

  private constructor(client: pg.Client) {
    this.#client = client;
    client.on("error", (cause) => this.#ownership.abort(new Error("Database ownership lost", { cause })));
    client.once("end", () => this.#ownership.abort(new Error("Database owner connection closed")));
  }

  static async open(url: string): Promise<Database> {
    const client = new pg.Client({ connectionString: url, application_name: "cloud-agent-harness" });
    const db = new Database(client);
    try {
      await client.connect();
      const lock = await client.query<{ owned: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS owned", [ownerKey]);
      if (!lock.rows[0].owned) throw new Error("Database already has an active owner");
      await client.query("SET synchronous_commit TO on");
      await db.migrate();
      return db;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }

  async transaction<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    if (this.#closing) throw new Error("Database is closed");
    const result = this.#pending.then(async () => {
      this.signal.throwIfAborted();
      await this.#client.query("BEGIN");
      let value: T;
      try {
        value = await work(this.#client);
      } catch (error) {
        try {
          await this.#client.query("ROLLBACK");
        } catch (cause) {
          this.#ownership.abort(new Error("Database rollback failed", { cause }));
          void this.close().catch(() => {});
        }
        throw error;
      }
      try {
        const committed = await this.#client.query("COMMIT");
        if (committed.command !== "COMMIT") throw new Error("PostgreSQL rolled back the transaction");
      } catch (cause) {
        // The transaction may already be durable. A new owner must read its outcome.
        const error = new Error("Database commit unconfirmed; reopen and reconcile", { cause });
        this.#ownership.abort(error);
        void this.close().catch(() => {});
        throw error;
      }
      return value;
    });
    this.#pending = result.then(() => {}, () => {});
    return result;
  }

  close(): Promise<void> {
    this.#closing ??= this.#pending.then(async () => {
      this.#ownership.abort(new Error("Database is closed"));
      await this.#client.end();
    });
    return this.#closing;
  }

  private async migrate(): Promise<void> {
    const directory = new URL("./migrations/", import.meta.url);
    const names = (await readdir(directory)).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
    await this.transaction(async (client) => {
      await client.query("CREATE SCHEMA IF NOT EXISTS harness_meta");
      await client.query("CREATE TABLE IF NOT EXISTS harness_meta.migrations (name text PRIMARY KEY)");
      const { rows } = await client.query<{ name: string }>("SELECT name FROM harness_meta.migrations");
      const installed = new Set(rows.map((row) => row.name));
      for (const name of names) {
        if (installed.has(name)) continue;
        await client.query(await readFile(new URL(name, directory), "utf8"));
        await client.query("INSERT INTO harness_meta.migrations (name) VALUES ($1)", [name]);
      }
    });
  }
}
