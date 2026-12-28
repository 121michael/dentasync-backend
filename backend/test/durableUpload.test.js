"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const blobs = require("../services/clinicUploadBlobs");
const { buildBackupContents } = require("../services/backupRecovery");

test("upload is rejected when durable storage is unavailable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-upload-"));
  const filePath = path.join(dir, "scan.png");
  fs.writeFileSync(filePath, Buffer.from("png"));
  const db = { async query() { const error = new Error("missing"); error.code = "42P01"; throw error; } };
  await assert.rejects(
    () => blobs.persistUpload(db, { relativePath: "uploads/patient-portal/scan.png", filePath }),
    (error) => error.code === "DURABLE_STORE_FAILED"
  );
});

test("contents mark archive files included only when checksum exists", () => {
  const contents = buildBackupContents({
    id: "dsb-1",
    file_name: "clinic.dsb",
    file_manifest: [
      { relativePath: "uploads/patient-portal/a.png", included: true, sha256: "abc", byteSize: 12 },
      { relativePath: "uploads/patient-portal/b.png", included: false, reason: "missing_referenced_file", recordId: "9" },
    ],
  });
  assert.equal(contents.includedFileCount, 1);
  assert.equal(contents.missingFileCount, 1);
  assert.equal(contents.coverageStatus, "incomplete");
  assert.equal(contents.missingFiles[0].reason, "missing_referenced_file");
});
