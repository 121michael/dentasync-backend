"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const blobs = require("../services/clinicUploadBlobs");
const { buildBackupContents, gzipJson } = require("../services/backupRecovery");

test("upload is rejected when durable storage is unavailable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-upload-"));
  const filePath = path.join(dir, "scan.png");
  fs.writeFileSync(filePath, Buffer.from("png"));
  const db = { async query() { const error = new Error("missing"); error.code = "42P01"; throw error; } };
  await assert.rejects(
    () => blobs.requireRememberFromFile(db, { relativePath: "uploads/patient-portal/scan.png", filePath }),
    (error) => error.code === "UPLOAD_DURABILITY_UNAVAILABLE" && error.status === 503
  );
});

test("contents mark a file included only when packed bytes match the checksum", () => {
  const bytes = Buffer.from("xray-bytes");
  const digest = require("crypto").createHash("sha256").update(bytes).digest("hex");
  const checksumOnly = buildBackupContents({
    id: "dsb-1",
    file_name: "clinic.dsb",
    status: "success",
    byte_size: 800,
    file_manifest: [
      { relativePath: "uploads/patient-portal/a.png", included: true, sha256: "abc", byteSize: 12 },
      { relativePath: "uploads/patient-portal/b.png", included: false, reason: "missing_referenced_file", recordId: "9" },
    ],
  });
  assert.equal(checksumOnly.includedFileCount, 0);
  assert.equal(checksumOnly.missingFileCount, 2);
  assert.equal(checksumOnly.files[0].reason, "bytes_not_in_archive");

  const verified = buildBackupContents({
    id: "dsb-2",
    file_name: "clinic.dsb",
    status: "success",
    byte_size: 800,
    payload: gzipJson({
      files: {
        included: [{
          relativePath: "uploads/patient-portal/a.png",
          included: true,
          sha256: digest,
          byteSize: bytes.length,
          contentBase64: bytes.toString("base64"),
        }],
        omitted: [],
      },
    }),
  });
  assert.equal(verified.includedFileCount, 1);
  assert.equal(verified.files[0].status, "included");

  const mismatched = buildBackupContents({
    id: "dsb-3",
    file_name: "clinic.dsb",
    status: "success",
    byte_size: 800,
    payload: gzipJson({
      files: {
        included: [{
          relativePath: "uploads/patient-portal/a.png",
          included: true,
          sha256: "deadbeef",
          byteSize: bytes.length,
          contentBase64: bytes.toString("base64"),
        }],
      },
    }),
  });
  assert.equal(mismatched.includedFileCount, 0);
  assert.equal(mismatched.files[0].reason, "checksum_mismatch");
});
