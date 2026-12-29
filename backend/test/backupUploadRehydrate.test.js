"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { gzipJson, BACKUP_MAGIC, FORMAT_VERSION } = require("../services/backupRecovery");
const {
  recoverMissingUploads,
  decodeVerifiedPackedFile,
  listRecentSuccessfulDsbRows,
  archiveLimit,
  ARCHIVE_LIMIT,
  RENDER_ARCHIVE_LIMIT,
} = require("../services/backupUploadRehydrate");

function digestOf(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function makeDb({ documents = [], blobs = new Map(), backups = [] } = {}) {
  const queries = [];
  return {
    blobs,
    backups,
    queries,
    async query(sql, params = []) {
      const text = String(sql);
      queries.push({ sql: text, params });
      if (text.includes("recover_upload_meta")) {
        assert.equal(/\bpayload\b/i.test(text), false, "metadata query must not select payload");
        return {
          rows: backups
            .filter((row) => row.status === "success" && row.payload)
            .map((row) => ({
              id: row.id,
              file_name: row.file_name,
              checksum_sha256: row.checksum_sha256,
              archive_format: row.archive_format,
              created_at: row.created_at,
            })),
        };
      }
      if (text.includes("recover_upload_payload")) {
        assert.match(text, /WHERE id = \$1/);
        assert.equal(params.length, 1);
        const row = backups.find((item) => String(item.id) === String(params[0]));
        return { rows: row ? [{ id: row.id, payload: row.payload }] : [] };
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

test("rehydrate lists archive metadata first and loads one payload at a time", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-rehydrate-bound-"));
  const firstBody = Buffer.from("first-archive");
  const secondBody = Buffer.from("second-archive");
  const firstPayload = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [] } },
    files: { included: [] },
  });
  const secondPayload = gzipJson({
    magic: BACKUP_MAGIC,
    formatVersion: FORMAT_VERSION,
    tables: { users: { rows: [] } },
    files: {
      included: [{
        relativePath: "uploads/patient-portal/xray.jpg",
        contentBase64: secondBody.toString("base64"),
        sha256: digestOf(secondBody),
        byteSize: secondBody.length,
        included: true,
      }],
    },
  });
  const db = makeDb({
    documents: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: secondBody.length }],
    backups: [
      {
        id: "newer-empty",
        status: "success",
        file_name: "newer.dsb",
        payload: firstPayload,
        created_at: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "older-hit",
        status: "success",
        file_name: "older.dsb",
        payload: secondPayload,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
  });

  const listed = await listRecentSuccessfulDsbRows(db, { env: {} });
  assert.equal(listed.length, 2);
  assert.equal(listed.every((row) => row.payload == null), true);
  assert.equal(db.queries.some((entry) => entry.sql.includes("recover_upload_meta")), true);
  assert.equal(db.queries.some((entry) => /\bpayload\b/i.test(entry.sql) && entry.sql.includes("recover_upload_meta")), false);

  db.queries.length = 0;
  const recovered = await recoverMissingUploads({ db, cwd, restoreToDisk: false, env: {} });
  assert.equal(recovered.recovered, 1);
  const payloadQueries = db.queries.filter((entry) => entry.sql.includes("recover_upload_payload"));
  assert.equal(payloadQueries.length, 2);
  assert.deepEqual(payloadQueries.map((entry) => entry.params[0]), ["newer-empty", "older-hit"]);
  assert.equal(
    db.queries.some((entry) => entry.sql.includes("recover_upload_meta") && /\bpayload\b/i.test(entry.sql)),
    false
  );
  void firstBody;
});

test("Render boots bound archive rehydrate work", () => {
  assert.equal(archiveLimit({}), ARCHIVE_LIMIT);
  assert.equal(archiveLimit({ RENDER: "true" }), RENDER_ARCHIVE_LIMIT);
  assert.equal(archiveLimit({ BACKUP_REHYDRATE_MAX_ARCHIVES: "1" }), 1);
  assert.equal(archiveLimit({ RENDER: "true", BACKUP_REHYDRATE_MAX_ARCHIVES: "0" }), 0);
});
