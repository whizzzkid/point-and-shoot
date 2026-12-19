/// <reference lib="dom" />
import "fake-indexeddb/auto";

import { assertEquals, assertRejects } from "@std/assert";
import { DB_NAME, openStore } from "../store.ts";
import {
  getAgent,
  listAgents,
  listAgentTargetSummaries,
  putAgent,
  setDefaultAgent,
  softDeleteAgent,
} from "./agent-repository.ts";
import type { AgentProfile } from "./types.ts";

function resetDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function makeProfile(id: string, overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id,
    cardUrl: `https://${id}.example.com/.well-known/agent-card.json`,
    displayName: `Agent ${id}`,
    selectedInterfaceUrl: `https://${id}.example.com/a2a`,
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0",
    securityRevision: "rev-1",
    streaming: true,
    defaultInputModes: ["text/markdown", "text/plain"],
    defaultOutputModes: ["text/plain"],
    isDefault: false,
    publicCardJson: "{}",
    cache: {},
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("agent repository - enforces unique active cardUrl and single default", async () => {
  await resetDb();
  await putAgent(makeProfile("a1", { isDefault: true, updatedAt: "2026-12-19T00:01:00.000Z" }));
  await putAgent(makeProfile("a2", { isDefault: true, updatedAt: "2026-12-19T00:02:00.000Z" }));

  const active = await listAgents();
  assertEquals(active.map((a) => [a.id, a.isDefault]), [
    ["a2", true],
    ["a1", false],
  ]);

  await assertRejects(
    () =>
      putAgent(
        makeProfile("dup", {
          cardUrl: "https://a1.example.com/.well-known/agent-card.json",
        }),
      ),
    Error,
    "already exists",
  );
  await resetDb();
});

Deno.test("agent repository - setDefaultAgent swaps defaults and rejects deleted/missing ids", async () => {
  await resetDb();
  await putAgent(makeProfile("a1", { isDefault: true }));
  await putAgent(makeProfile("a2", { isDefault: false }));

  await setDefaultAgent("a2", "2026-12-19T01:00:00.000Z");
  assertEquals((await getAgent("a1"))?.isDefault, false);
  assertEquals((await getAgent("a2"))?.isDefault, true);

  await assertRejects(() => setDefaultAgent("missing"), Error, "not found");
  await softDeleteAgent("a1", "2026-12-19T01:01:00.000Z");
  await assertRejects(() => setDefaultAgent("a1"), Error, "deleted");
  await resetDb();
});

Deno.test("agent repository - softDelete preserves historical lookup and promotes replacement default", async () => {
  await resetDb();
  await putAgent(makeProfile("a1", { isDefault: true, updatedAt: "2026-12-19T00:01:00.000Z" }));
  await putAgent(makeProfile("a2", { isDefault: false, updatedAt: "2026-12-19T00:05:00.000Z" }));

  const deleted = await softDeleteAgent("a1", "2026-12-19T01:00:00.000Z");
  assertEquals(deleted?.deletedAt, "2026-12-19T01:00:00.000Z");

  assertEquals((await listAgents()).map((a) => [a.id, a.isDefault]), [["a2", true]]);
  assertEquals((await listAgents({ includeDeleted: true })).length, 2);
  assertEquals((await getAgent("a1"))?.deletedAt, "2026-12-19T01:00:00.000Z");

  // Re-adding the same cardUrl after soft-deletion succeeds.
  await putAgent(
    makeProfile("a1-readded", { cardUrl: "https://a1.example.com/.well-known/agent-card.json" }),
  );
  assertEquals((await listAgents()).length, 2);
  await resetDb();
});

Deno.test("agent repository - listAgentTargetSummaries projects non-secret fields and skips corrupt records", async () => {
  await resetDb();
  await putAgent(makeProfile("beta", { displayName: "Beta", isDefault: false }));
  await putAgent(makeProfile("alpha", { displayName: "Alpha", isDefault: true }));

  const db = await openStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("agents", "readwrite");
      tx.objectStore("agents").put({ id: "corrupt" });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  const summaries = await listAgentTargetSummaries((p) =>
    p.id === "alpha" ? "connected" : "required"
  );
  assertEquals(summaries, [
    {
      id: "alpha",
      name: "Alpha",
      isDefault: true,
      authentication: "connected",
      origin: "https://alpha.example.com",
    },
    {
      id: "beta",
      name: "Beta",
      isDefault: false,
      authentication: "required",
      origin: "https://beta.example.com",
    },
  ]);
  await resetDb();
});
