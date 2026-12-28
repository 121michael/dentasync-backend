"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { gzipJson, BACKUP_MAGIC, FORMAT_VERSION } = require("../services/backupRecovery");
const { recoverMissingUploads, decodeVerifiedPackedFile } = require("../services/backupUploadRehydrate");

function digestOf(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function makeDb({ documents = [], blobs = new Map(), backups = [] } = {}) {
  return {
    blobs,
    backups,
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes("recover_upload_bytes")) {
        return { rows: backups.filter((row) => row.status === "success" && row.payload) };
      }
      if (text.includes("INSERT INTO clinic_upload_blobs")) {
        blobs.set(params[0], {
          relative_path: params[0],
          sha256: params[1],
          byte_size: params[2],
          content: Buffer.from(params[3]),
        });
        return { rows: [] };
      }
      if (text.includes("FROM clinic_upload_blobs") && text.includes("WHERE relative_path")) {
        const row = blobs.get(params[0]);
        return { rows: row ? [row] : [] };
      }
      if (text.includes("FROM clinic_upload_blobs")) {
        return { rows: [] };
      }
      if (text.includes("FROM patient_portal_documents")) {
        return { rows: documents };
      }
      if (
        text.includes("FROM dental_procedure_authorizations") ||
        text.includes("FROM prescription_pdfs") ||
        text.includes("FROM prescription_signatures") ||
        text.includes("FROM admin_portal_document_sync_jobs")
      ) {
        return { rows: [] };
      }
      throw new Error(`Unexpected test query: ${text}`);
    },
  };
}

test("recover copies verified bytes from an older archive and does not invent missing files", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-rehydrate-"));
  const body = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x11, 0x22]);
  const digest = digestOf(body);
  const payload = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [] } },
    files: {
      included: [{
        relativePath: "uploads/patient-portal/xray.jpg",
        contentBase64: body.toString("base64"),
        sha256: digest,
        byteSize: body.length,
        included: true,
      }],
    },
  });
  const db = makeDb({
    documents: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: body.length }],
    backups: [{
      id: "old-1",
      status: "success",
      file_name: "old.dsb",
      payload,
      created_at: "2026-01-01T00:00:00.000Z",
    }],
  });
  const recovered = await recoverMissingUploads({ db, cwd, restoreToDisk: true });
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.stillMissing, 0);
  assert.equal(db.blobs.get("uploads/patient-portal/xray.jpg").sha256, digest);
  assert.equal(
    fs.readFileSync(path.join(cwd, "uploads", "patient-portal", "xray.jpg")).equals(body),
    true
  );

  const empty = makeDb({
    documents: [{ id: "doc-missing", stored_name: "never-packed.png", byte_size: 12 }],
    backups: [{
      id: "old-empty",
      status: "success",
      file_name: "old.dsb",
      payload: gzipJson({
        magic: BACKUP_MAGIC,
        formatVersion: FORMAT_VERSION,
        tables: { users: { rows: [] } },
        files: { included: [] },
      }),
    }],
  });
  const invented = await recoverMissingUploads({ db: empty, cwd, restoreToDisk: false });
  assert.equal(invented.recovered, 0);
  assert.equal(invented.stillMissing, 1);
  assert.equal(empty.blobs.size, 0);
});

test("recover rejects checksum mismatch and does not store invented bytes", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-rehydrate-bad-"));
  const body = Buffer.from("archive-bytes");
  const payload = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [] } },
    files: {
      included: [{
        relativePath: "uploads/patient-portal/xray.jpg",
        contentBase64: body.toString("base64"),
        sha256: "0".repeat(64),
        included: true,
      }],
    },
  });
  const db = makeDb({
    documents: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: body.length }],
    backups: [{ id: "old-1", status: "success", file_name: "old.dsb", payload }],
  });
  const result = await recoverMissingUploads({ db, cwd, restoreToDisk: false });
  assert.equal(result.recovered, 0);
  assert.equal(result.stillMissing, 1);
  assert.equal(db.blobs.size, 0);
});

test("recover skips traversal paths from packed archives", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-rehydrate-trav-"));
  const body = Buffer.from("secret");
  const payload = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [] } },
    files: {
      included: [{
        relativePath: "../etc/passwd",
        contentBase64: body.toString("base64"),
        sha256: digestOf(body),
        included: true,
      }],
    },
  });
  const db = makeDb({
    documents: [{ id: "doc-1", stored_name: "passwd", byte_size: body.length }],
    backups: [{ id: "old-1", status: "success", file_name: "old.dsb", payload }],
  });
  const result = await recoverMissingUploads({ db, cwd, restoreToDisk: true });
  assert.equal(result.recovered, 0);
  assert.equal(fs.existsSync(path.join(cwd, "etc")), false);
  assert.equal(decodeVerifiedPackedFile({
    relativePath: "uploads/patient-portal/../../etc/passwd",
    contentBase64: body.toString("base64"),
    sha256: digestOf(body),
    included: true,
  }), null);
});
