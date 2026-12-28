"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const crypto = require("node:crypto");
const { collectUploadFiles, restoreUploadFiles, describeFileCoverage, resolveBackupFilesCwd, DEFAULT_ROOTS } = require("../services/backupFiles");
const { normalizeArchiveRelativePath, validatePackedRestoreManifest } = require("../services/backupRestorePaths");

function writeDoc(root, name, body) {
  fs.mkdirSync(root, { recursive: true });
  const full = path.join(root, name);
  fs.writeFileSync(full, body);
  return full;
}

test("legacy nested database files are packed once for repeated references", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-legacy-blob-"));
  const body = Buffer.from("%PDF-1.4 synthetic legacy\n%%EOF\n");
  const db = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [
          { id: "a", stored_name: "scan.pdf", byte_size: body.length },
          { id: "b", stored_name: "scan.pdf", byte_size: body.length },
        ] };
      }
      if (sql.includes("regexp_replace")) {
        return { rows: [{ relative_path: "uploads/medical-documents/legacy/scan.pdf", content: body, byte_size: body.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.referencedCount, 2);
  assert.equal(packed.included.length, 1);
  assert.equal(packed.included[0].relativePath, "uploads/medical-documents/scan.pdf");
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("legacy reference tables without byte_size still contribute files", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-legacy-schema-"));
  const body = Buffer.from("synthetic image");
  writeDoc(path.join(cwd, "uploads", "patient-portal"), "scan.jpg", body);
  const db = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        if (!sql.includes("NULL::bigint")) {
          const error = new Error('column "byte_size" does not exist');
          error.code = "42703";
          throw error;
        }
        return { rows: [{ id: "a", stored_name: "scan.jpg", byte_size: null }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("sync documents can be recovered from a different supported blob root", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-cross-root-"));
  const body = Buffer.from("%PDF-1.4 synthetic sync\n%%EOF\n");
  const db = {
    async query(sql) {
      if (sql.includes("admin_portal_document_sync_jobs")) {
        return { rows: [{ id: "sync-1", stored_name: "scan.pdf", byte_size: body.length }] };
      }
      if (sql.includes("regexp_replace")) {
        return { rows: [{ relative_path: "uploads/patient-portal/scan.pdf", content: body,
          sha256: crypto.createHash("sha256").update(body).digest("hex") }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.included[0].relativePath, "uploads/admin-document-sync/scan.pdf");
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("a referenced file in another upload directory is packed at its expected location", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-alternate-disk-"));
  const body = Buffer.from("%PDF-1.4 synthetic disk\n%%EOF\n");
  writeDoc(path.join(cwd, "uploads", "medical-documents"), "scan.pdf", body);
  const db = {
    async query(sql) {
      if (sql.includes("admin_portal_document_sync_jobs")) {
        return { rows: [{ id: "sync-1", stored_name: "scan.pdf", byte_size: body.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.included.length, 1);
  assert.equal(packed.included[0].relativePath, "uploads/admin-document-sync/scan.pdf");
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("ambiguous legacy filenames are reported instead of selecting a random file", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-ambiguous-"));
  const db = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "a", stored_name: "scan.pdf", byte_size: null }] };
      }
      if (sql.includes("regexp_replace")) {
        return { rows: [
          { relative_path: "uploads/patient-portal/old/scan.pdf", content: Buffer.from("one") },
          { relative_path: "uploads/medical-documents/old/scan.pdf", content: Buffer.from("two") },
        ] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, false);
  assert.equal(packed.included.length, 0);
  assert.equal(packed.omitted[0].reason, "ambiguous_stored_file");
});

test("an explicit incomplete manifest overrides a complete coverage marker", () => {
  const coverage = describeFileCoverage({
    included: [{ kind: "coverage", status: "complete" }, { included: true, contentBase64: "YQ==" }],
    omitted: [{ reason: "missing_referenced_file" }],
  });
  assert.equal(coverage.status, "incomplete");
  assert.equal(coverage.omittedCount, 1);
});

test("configured uploads directory and parent resolve to the same backup root", () => {
  const parent = path.join(os.tmpdir(), "ds-configured-root");
  assert.equal(resolveBackupFilesCwd({ UPLOADS_DIR: path.join(parent, "uploads") }), path.resolve(parent));
  assert.equal(resolveBackupFilesCwd({ DENTASYNC_UPLOAD_ROOT: parent }), path.resolve(parent));
});

test("collectUploadFiles packs X-rays and PDFs with checksums and fails when a referenced file is missing", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-files-"));
  const xray = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02, 0x03]);
  const pdf = Buffer.from("%PDF-1.4 synthetic\n%%EOF\n");
  writeDoc(path.join(cwd, "uploads", "patient-portal"), "xray.jpg", xray);
  writeDoc(path.join(cwd, "uploads", "prescriptions"), "rx.pdf", pdf);
  const db = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: xray.length }] };
      }
      if (sql.includes("prescription_pdfs")) {
        return { rows: [{ id: "pdf-1", stored_name: "rx.pdf", byte_size: pdf.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.coverage, "complete");
  assert.ok(packed.included.some((file) => file.relativePath.endsWith("xray.jpg") && file.contentBase64));
  assert.ok(packed.included.some((file) => file.relativePath.endsWith("rx.pdf")));

  const missingDb = {
    async query(sql) {
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-missing", stored_name: "gone.png", byte_size: 12 }] };
      }
      return { rows: [] };
    },
  };
  const incomplete = await collectUploadFiles({ cwd, db: missingDb });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.coverage, "incomplete");
  assert.ok(incomplete.problems.some((item) => item.reason === "missing_referenced_file"));
});

test("restoreUploadFiles writes bytes that still open and rejects checksum mismatch", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-restore-"));
  const body = Buffer.from("%PDF-1.4 drill\n%%EOF\n");
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const restored = restoreUploadFiles(
    [
      {
        relativePath: "uploads/prescriptions/rx.pdf",
        contentBase64: body.toString("base64"),
        sha256: digest,
        included: true,
      },
    ],
    { cwd, dryRun: false }
  );
  assert.equal(restored[0].opened, true);
  const written = fs.readFileSync(path.join(cwd, "uploads", "prescriptions", "rx.pdf"));
  assert.equal(written.equals(body), true);
  assert.throws(
    () =>
      restoreUploadFiles(
        [
          {
            relativePath: "uploads/prescriptions/bad.pdf",
            contentBase64: body.toString("base64"),
            sha256: "0".repeat(64),
            included: true,
          },
        ],
        { cwd, dryRun: true }
      ),
    /checksum mismatch/i
  );
});

test("collectUploadFiles packs referenced files from clinic_upload_blobs when disk is empty", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-blob-"));
  const xray = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02, 0x03]);
  const digest = crypto.createHash("sha256").update(xray).digest("hex");
  const blobs = {
    "uploads/patient-portal/xray.jpg": { content: xray, sha256: digest, byte_size: xray.length },
  };
  const db = {
    async query(sql, params) {
      if (sql.includes("FROM clinic_upload_blobs")) {
        const row = blobs[params?.[0]];
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-1", stored_name: "xray.jpg", byte_size: xray.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.coverage, "complete");
  assert.equal(packed.included.length, 1);
  assert.equal(packed.included[0].relativePath, "uploads/patient-portal/xray.jpg");
  assert.equal(packed.included[0].contentBase64, xray.toString("base64"));
});

test("blob lookup tries every referenced root, not only the first", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-alt-root-blob-"));
  const body = Buffer.from("%PDF-1.4 medical-documents root\n%%EOF\n");
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const blobs = {
    "uploads/medical-documents/scan.pdf": { content: body, sha256: digest, byte_size: body.length },
  };
  const db = {
    async query(sql, params) {
      if (sql.includes("FROM clinic_upload_blobs") && !sql.includes("regexp_replace")) {
        const row = blobs[params?.[0]];
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-1", stored_name: "scan.pdf", byte_size: body.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.included.length, 1);
  assert.equal(packed.included[0].relativePath, "uploads/medical-documents/scan.pdf");
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("blob lookup uses stored_name when it already starts with uploads/", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-stored-uploads-"));
  const body = Buffer.from("%PDF-1.4 stored-name uploads path\n%%EOF\n");
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const blobs = {
    "uploads/medical-documents/scan.pdf": { content: body, sha256: digest, byte_size: body.length },
  };
  const db = {
    async query(sql, params) {
      if (sql.includes("FROM clinic_upload_blobs") && !sql.includes("regexp_replace")) {
        const row = blobs[params?.[0]];
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("patient_portal_documents")) {
        return { rows: [{ id: "doc-1", stored_name: "uploads/medical-documents/scan.pdf", byte_size: body.length }] };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, true);
  assert.equal(packed.included[0].relativePath, "uploads/medical-documents/scan.pdf");
  assert.equal(packed.included[0].contentBase64, body.toString("base64"));
});

test("omitted referenced files are never marked included", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-omitted-never-"));
  const body = Buffer.from("live-bytes");
  const db = {
    async query(sql, params) {
      if (sql.includes("FROM clinic_upload_blobs") && !sql.includes("regexp_replace")) {
        if (params?.[0] === "uploads/patient-portal/corrupt.jpg") {
          return {
            rows: [{
              content: body,
              sha256: "0".repeat(64),
              byte_size: body.length,
            }],
          };
        }
        return { rows: [] };
      }
      if (sql.includes("patient_portal_documents")) {
        return {
          rows: [
            { id: "missing", stored_name: "gone.png", byte_size: 12 },
            { id: "corrupt", stored_name: "corrupt.jpg", byte_size: body.length },
          ],
        };
      }
      return { rows: [] };
    },
  };
  const packed = await collectUploadFiles({ cwd, db });
  assert.equal(packed.complete, false);
  assert.equal(packed.coverage, "incomplete");
  assert.equal(packed.included.length, 0);
  assert.ok(packed.omitted.some((item) => item.reason === "missing_referenced_file"));
  assert.ok(packed.omitted.some((item) => item.reason === "checksum_mismatch"));
  assert.equal(packed.included.some((file) => file.included === true), false);
});

test("describeFileCoverage never treats omitted files as complete", () => {
  const coverage = describeFileCoverage({
    included: [{ relativePath: "a.jpg", sha256: "abc", included: true, contentBase64: "YQ==" }],
    omitted: [{ relativePath: "b.pdf", reason: "missing_referenced_file" }],
  });
  assert.equal(coverage.status, "incomplete");
  assert.equal(coverage.embeddedFilesPresent, true);
});

function packedPdf(relativePath) {
  const body = Buffer.from("%PDF-1.4 synthetic\n%%EOF\n");
  return {
    relativePath,
    contentBase64: body.toString("base64"),
    sha256: crypto.createHash("sha256").update(body).digest("hex"),
    included: true,
  };
}

test("restoreUploadFiles rejects traversal, absolute, UNC, duplicate, and invalid-root paths", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-path-"));
  const outside = path.join(cwd, "outside.txt");
  const cases = [
    "../outside.txt",
    "..\\outside.txt",
    "uploads/prescriptions/../../outside.txt",
    "uploads\\prescriptions\\..\\..\\outside.txt",
    "/tmp/evil.pdf",
    "C:\\Windows\\evil.pdf",
    "C:/Windows/evil.pdf",
    "\\\\server\\share\\evil.pdf",
    "//server/share/evil.pdf",
    "uploads/not-a-root/file.pdf",
    "",
    ".",
  ];
  for (const relativePath of cases) {
    assert.throws(
      () => restoreUploadFiles([{ ...packedPdf("uploads/prescriptions/ok.pdf"), relativePath }], { cwd, dryRun: false }),
      /rejected|incomplete|checksum/i
    );
  }
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fs.existsSync(path.join(cwd, "outside.txt")), false);
  assert.throws(
    () =>
      restoreUploadFiles(
        [packedPdf("uploads/prescriptions/dup.pdf"), packedPdf("uploads\\prescriptions\\dup.pdf")],
        { cwd, dryRun: true }
      ),
    /duplicate/i
  );
});

test("restoreUploadFiles rejects symlink escapes and does not write outside the allowed root", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ds-link-"));
  const allowed = path.join(cwd, "uploads", "prescriptions");
  const secret = path.join(cwd, "secret.txt");
  fs.mkdirSync(allowed, { recursive: true });
  fs.writeFileSync(secret, "secret");
  const link = path.join(allowed, "escape");
  try {
    fs.symlinkSync(path.dirname(secret), link, "dir");
  } catch {
    return;
  }
  assert.throws(
    () =>
      restoreUploadFiles(
        [packedPdf("uploads/prescriptions/escape/secret.txt")],
        { cwd, dryRun: false }
      ),
    /symlink|rejected/i
  );
  assert.equal(fs.readFileSync(secret, "utf8"), "secret");
});

test("validatePackedRestoreManifest rejects link entries before any write", () => {
  assert.throws(
    () =>
      validatePackedRestoreManifest(
        [{ ...packedPdf("uploads/prescriptions/x.pdf"), type: "symlink" }],
        { roots: DEFAULT_ROOTS }
      ),
    /symlink/i
  );
  assert.equal(normalizeArchiveRelativePath("uploads\\patient-portal\\xray.jpg"), "uploads/patient-portal/xray.jpg");
});
