"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const clinicalPatients = require("../services/clinicalPatients");

test("missing approved_by rolls back to the savepoint so the fallback can run", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("approved_by")) {
        const error = new Error('column "approved_by" of relation "admin_portal_document_sync_jobs" does not exist');
        error.code = "42703";
        throw error;
      }
      return { rows: [] };
    },
  };

  await assert.rejects(
    () => clinicalPatients.withSavepoint(client, "sync_mark_synced", async () =>
      client.query("UPDATE admin_portal_document_sync_jobs SET approved_by = $5")
    ),
    (error) => error.code === "42703"
  );
  assert.ok(calls.some((sql) => sql.startsWith("SAVEPOINT")));
  assert.ok(calls.some((sql) => sql.startsWith("ROLLBACK TO SAVEPOINT")));

  await client.query("UPDATE admin_portal_document_sync_jobs SET status = 'synced'");
  assert.equal(calls.at(-1).includes("approved_by"), false);
});
