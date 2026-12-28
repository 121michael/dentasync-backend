"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { buildBackupContents, createBackupRecoveryService, gzipJson } = require("../services/backupRecovery");

test("dump contents come from the stored manifest, not live counts", () => {
  const contents = buildBackupContents({
    id: "dump-1",
    archive_format: "pg_dump_custom",
    file_name: "clinic.dump",
    byte_size: 1200,
    table_count: 2,
    row_count: 5,
    table_names: ["clinic_patient_records", "appointments"],
    dump_manifest: { rowCounts: { clinic_patient_records: 3, appointments: 2 } },
    status: "success",
    created_at: "2026-12-27T00:00:00.000Z",
  });
  assert.equal(contents.format, ".dump");
  assert.equal(contents.recordCount, 5);
  assert.equal(contents.countsSource, "dump_manifest");
  assert.match(contents.limitation, /X-rays/);
  const patients = contents.categories.find((item) => item.id === "patients");
  assert.equal(patients.recordCount, 3);
});

test("dsb contents use archive payload counts and flag missing files", () => {
  const bytes = Buffer.from("xray");
  const digest = require("crypto").createHash("sha256").update(bytes).digest("hex");
  const payload = gzipJson({
    rowCounts: { clinic_patient_records: 1, queue_entries: 4 },
    files: {
      included: [{
        relativePath: "uploads/xray.png",
        byteSize: bytes.length,
        included: true,
        sha256: digest,
        contentBase64: bytes.toString("base64"),
      }],
      omitted: [],
    },
  });
  const contents = buildBackupContents({
    id: "dsb-1",
    file_name: "clinic.dsb",
    byte_size: 800,
    table_names: ["clinic_patient_records", "queue_entries"],
    payload,
    file_manifest: [
      { relativePath: "uploads/xray.png", byteSize: bytes.length, included: true, sha256: digest },
      { relativePath: "uploads/missing.pdf", byteSize: 0, reason: "missing_referenced_file" },
    ],
    status: "success",
  });
  assert.equal(contents.format, ".dsb");
  assert.equal(contents.includedFileCount, 1);
  assert.equal(contents.missingFileCount, 1);
  assert.equal(contents.files.find((file) => file.fileName.endsWith("missing.pdf")).status, "missing");
  assert.equal(contents.files.find((file) => file.fileName.endsWith("missing.pdf")).reason, "missing_referenced_file");
});

test("unreadable backup reports unverified counts", () => {
  const contents = buildBackupContents({
    id: "bad-1",
    file_name: "clinic.dsb",
    table_names: ["users"],
    status: "success",
    byte_size: 12,
    payload: Buffer.from("not-a-backup"),
  });
  assert.equal(contents.countsSource, "unavailable");
  assert.match(contents.limitation, /could not be verified/);
});

test("describeBackupContents on an in_progress 0-byte row returns unfinished and does not throw", async () => {
  const row = {
    id: "stuck-1",
    status: "in_progress",
    pipeline_status: "verifying",
    file_name: "stuck.dsb",
    byte_size: 0,
    payload: Buffer.alloc(0),
    created_at: "2026-12-28T00:00:00.000Z",
  };
  const direct = buildBackupContents(row);
  assert.equal(direct.unfinished, true);
  assert.equal(direct.format, "unknown");
  assert.deepEqual(direct.files, []);
  assert.deepEqual(direct.categories, []);
  assert.match(direct.limitation, /still running/i);

  const db = {
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
      if (text.includes("pg_advisory_unlock")) return { rows: [] };
      if (text.includes("FROM admin_portal_backups WHERE id")) {
        return { rows: String(params[0]) === row.id ? [row] : [] };
      }
      throw new Error(`Unexpected test query: ${text}`);
    },
  };
  const service = createBackupRecoveryService({
    db,
    env: { BACKUP_SKIP_PG_DUMP: "true" },
    notifyAdmin: async () => 0,
  });
  const contents = await service.describeBackupContents(row.id);
  assert.equal(contents.unfinished, true);
  assert.equal(contents.format, "unknown");
  assert.match(contents.limitation, /still running/i);
});
