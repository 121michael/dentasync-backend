"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  MAX_BLOB_BYTES,
  requireRememberBlob,
  requireRememberFromFile,
} = require("../services/clinicUploadBlobs");

test("durable upload storage accepts a synthetic file within the 12 MB upload limit", async () => {
  let inserted = null;
  const db = {
    async query(sql, values) {
      assert.match(sql, /INSERT INTO clinic_upload_blobs/);
      inserted = values;
      return { rows: [] };
    },
  };
  const buffer = Buffer.alloc(8 * 1024 * 1024 + 1, 7);
  assert.ok(buffer.length <= MAX_BLOB_BYTES);
  assert.equal(
    await requireRememberBlob(db, {
      relativePath: "uploads/patient-portal/synthetic-xray.jpg",
      buffer,
    }),
    true
  );
  assert.equal(inserted[0], "uploads/patient-portal/synthetic-xray.jpg");
  assert.equal(inserted[2], buffer.length);
  assert.deepEqual(inserted[3], buffer);
});
test("durable upload storage rejects files over its configured bound", async () => {
  let queried = false;
  const db = { async query() { queried = true; return { rows: [] }; } };
  await assert.rejects(
    () => requireRememberBlob(db, {
      relativePath: "uploads/patient-portal/oversized.pdf",
      buffer: Buffer.alloc(MAX_BLOB_BYTES + 1),
    }),
    (error) => error.code === "UPLOAD_DURABILITY_UNAVAILABLE" && error.status === 503 && /12 MB/.test(error.message)
  );
  assert.equal(queried, false);
});

test("missing clinic upload blob schema fails closed instead of pretending upload is durable", async () => {
  const db = {
    async query() {
      const error = new Error("relation clinic_upload_blobs does not exist");
      error.code = "42P01";
      throw error;
    },
  };
  await assert.rejects(
    () => requireRememberBlob(db, {
      relativePath: "uploads/patient-portal/synthetic.pdf",
      buffer: Buffer.from("synthetic document bytes"),
    }),
    (error) => error.code === "UPLOAD_DURABILITY_UNAVAILABLE" && error.status === 503 && /migration/i.test(error.message)
  );
});

test("empty files, oversized files, and paths outside uploads/ are not stored", async () => {
  let queried = false;
  const db = { async query() { queried = true; return { rows: [] }; } };
  await assert.rejects(
    () => requireRememberBlob(db, { relativePath: "uploads/patient-portal/empty.bin", buffer: Buffer.alloc(0) }),
    (error) => error.status === 503 && error.code === "UPLOAD_DURABILITY_UNAVAILABLE"
  );
  await assert.rejects(
    () => requireRememberBlob(db, { relativePath: "etc/passwd", buffer: Buffer.from("x") }),
    (error) => error.status === 503
  );
  assert.equal(queried, false);
  const { rememberBlob, rememberFromFile } = require("../services/clinicUploadBlobs");
  assert.equal(await rememberBlob(db, { relativePath: "uploads/patient-portal/empty.bin", buffer: Buffer.alloc(0) }), false);
  assert.equal(await rememberBlob(db, { relativePath: "../uploads/escape.bin", buffer: Buffer.from("x") }), false);
});

test("missing clinic_upload_blobs schema logs a visible error without secrets", async () => {
  const messages = [];
  const original = console.error;
  console.error = (...args) => { messages.push(args.map(String).join(" ")); };
  const db = {
    async query() {
      const error = new Error("relation clinic_upload_blobs does not exist");
      error.code = "42P01";
      throw error;
    },
  };
  try {
    await assert.rejects(
      () => requireRememberBlob(db, {
        relativePath: "uploads/patient-portal/synthetic.pdf",
        buffer: Buffer.from("synthetic document bytes"),
      }),
      (error) => error.status === 503
    );
    assert.ok(messages.some((line) => /clinic_upload_blobs/i.test(line) && /067/i.test(line)));
    assert.equal(messages.some((line) => /password|secret|token/i.test(line)), false);
  } finally {
    console.error = original;
  }
});

test("durable file helper reads the synthetic file before acknowledging storage", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dentasync-upload-blob-test-"));
  const filePath = path.join(directory, "synthetic.pdf");
  const source = Buffer.from("synthetic document content");
  fs.writeFileSync(filePath, source);
  let stored = null;
  const db = {
    async query(_sql, values) {
      stored = values;
      return { rows: [] };
    },
  };
  try {
    assert.equal(
      await requireRememberFromFile(db, {
        relativePath: "uploads/admin-document-sync/synthetic.pdf",
        filePath,
      }),
      true
    );
    assert.deepEqual(stored[3], source);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
