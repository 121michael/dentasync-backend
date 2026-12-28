"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { buildBackupContents, gzipJson } = require("../services/backupRecovery");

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
  const payload = gzipJson({
    rowCounts: { clinic_patient_records: 1, queue_entries: 4 },
    files: { included: [], omitted: [] },
  });
  const contents = buildBackupContents({
    id: "dsb-1",
    file_name: "clinic.dsb",
    byte_size: 800,
    table_names: ["clinic_patient_records", "queue_entries"],
    payload,
    file_manifest: [
      { relativePath: "uploads/xray.png", byteSize: 100, included: true, sha256: "abc" },
      { relativePath: "uploads/missing.pdf", byteSize: 0, reason: "missing_referenced_file" },
    ],
    status: "success",
  });
  assert.equal(contents.format, ".dsb");
  assert.equal(contents.includedFileCount, 1);
  assert.equal(contents.missingFileCount, 1);
  assert.equal(contents.files[1].status, "missing");
  assert.equal(contents.files[1].reason, "missing_referenced_file");
});

test("unreadable backup reports unverified counts", () => {
  const contents = buildBackupContents({
    id: "bad-1",
    file_name: "clinic.dsb",
    table_names: ["users"],
    payload: Buffer.from("not-a-backup"),
  });
  assert.equal(contents.countsSource, "unavailable");
  assert.match(contents.limitation, /could not be verified/);
});
