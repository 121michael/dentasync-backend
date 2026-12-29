"use strict";

const crypto = require("crypto");
const path = require("path");
const { listReferencedUploads, restoreUploadFiles, DEFAULT_ROOTS, resolveBackupFilesCwd } = require("./backupFiles");
const { rememberBlob, readBlob } = require("./clinicUploadBlobs");
const { normalizeArchiveRelativePath } = require("./backupRestorePaths");

const ARCHIVE_LIMIT = 25;
const RENDER_ARCHIVE_LIMIT = 3;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function isDumpRow(row) {
  return String(row?.file_name || "").toLowerCase().endsWith(".dump")
    || String(row?.archive_format || "") === "pg_dump_custom";
}

function archiveLimit(env = process.env) {
  const explicit = Number(env.BACKUP_REHYDRATE_MAX_ARCHIVES);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Math.min(Math.floor(explicit), ARCHIVE_LIMIT);
  }
  if (String(env.RENDER || "").toLowerCase() === "true") {
    return RENDER_ARCHIVE_LIMIT;
  }
  return ARCHIVE_LIMIT;
}

function loadArchiveParsers() {
  const { unwrapArchive, gunzipJson } = require("./backupRecovery");
  const { innerArchiveBuffer } = require("./backupReadableZip");
  return { unwrapArchive, gunzipJson, innerArchiveBuffer };
}

function decodeVerifiedPackedFile(file) {
  if (!file || file.included === false || !file.contentBase64) return null;
  let normalized;
  try {
    normalized = normalizeArchiveRelativePath(file.relativePath);
  } catch {
    return null;
  }
  let buffer;
  try {
    buffer = Buffer.from(String(file.contentBase64), "base64");
  } catch {
    return null;
  }
  if (!buffer.length) return null;
  const digest = sha256(buffer);
  if (!file.sha256 || digest !== String(file.sha256).toLowerCase()) return null;
  return { relativePath: normalized, buffer, sha256: digest };
}

function parsePackedFiles(buffer, env, parsers) {
  if (!buffer || !buffer.length) return [];
  try {
    let inner = parsers.unwrapArchive(buffer, env);
    inner = parsers.innerArchiveBuffer(inner);
    const parsed = parsers.gunzipJson(inner);
    const included = parsed?.files?.included;
    return Array.isArray(included) ? included : [];
  } catch {
    return [];
  }
}

async function listRecentSuccessfulDsbRows(db, { env = process.env } = {}) {
  const limit = archiveLimit(env);
  if (!db || typeof db.query !== "function" || limit <= 0) return [];
  const sql = `SELECT /* recover_upload_meta */
                      id, file_name, checksum_sha256, archive_format, encryption,
                      offsite_object_key, created_at
               FROM admin_portal_backups
               WHERE status = 'success'
                 AND COALESCE(archive_format, '') <> 'pg_dump_custom'
                 AND LOWER(COALESCE(file_name, '')) NOT LIKE '%.dump'
               ORDER BY created_at DESC
               LIMIT ${limit}`;
  try {
    const result = await db.query(sql);
    return (result.rows || []).filter((row) => !isDumpRow(row));
  } catch (error) {
    if (error?.code !== "42703") throw error;
    const fallback = await db.query(
      `SELECT /* recover_upload_meta */
              id, file_name, checksum_sha256, created_at
       FROM admin_portal_backups
       WHERE status = 'success'
         AND LOWER(COALESCE(file_name, '')) NOT LIKE '%.dump'
       ORDER BY created_at DESC
       LIMIT ${limit}`
    );
    return (fallback.rows || []).filter((row) => !isDumpRow(row));
  }
}

async function loadBackupPayload(db, id) {
  if (!db || typeof db.query !== "function" || id == null) return null;
  const result = await db.query(
    `SELECT /* recover_upload_payload */
            id, payload
     FROM admin_portal_backups
     WHERE id = $1
     LIMIT 1`,
    [id]
  );
  return result.rows?.[0]?.payload || null;
}

function missingKeys(entry) {
  const keys = [];
  if (entry.relativePath) keys.push(String(entry.relativePath).replace(/\\/g, "/"));
  if (entry.storedName) {
    const stored = String(entry.storedName).replace(/\\/g, "/");
    keys.push(stored);
    if (!stored.startsWith("uploads/")) {
      keys.push(`uploads/patient-portal/${path.posix.basename(stored)}`);
      keys.push(`uploads/medical-documents/${path.posix.basename(stored)}`);
    }
  }
  return [...new Set(keys.filter(Boolean))];
}

function matchPackedToMissing(packed, missing) {
  const packedPath = packed.relativePath;
  const packedBase = path.posix.basename(packedPath);
  const exact = missing.find((entry) => missingKeys(entry).includes(packedPath));
  if (exact) return exact;
  const baseHits = missing.filter((entry) => {
    const names = missingKeys(entry).map((key) => path.posix.basename(key));
    return names.includes(packedBase);
  });
  return baseHits.length === 1 ? baseHits[0] : null;
}

async function persistRecoveredBytes(db, { relativePath, buffer, sha256: digest }, { cwd, restoreToDisk }) {
  const saved = await rememberBlob(db, { relativePath, buffer });
  if (!saved) return false;
  const verified = await readBlob(db, relativePath);
  if (!verified?.buffer?.length) return false;
  if (sha256(verified.buffer) !== digest) return false;
  if (restoreToDisk) {
    try {
      restoreUploadFiles(
        [{
          relativePath,
          contentBase64: buffer.toString("base64"),
          sha256: digest,
          included: true,
        }],
        { cwd, dryRun: false, roots: DEFAULT_ROOTS }
      );
    } catch {
      /* disk restore is optional; the durable blob is the recovery */
    }
  }
  return true;
}

async function recoverMissingUploads({
  db,
  env = process.env,
  cwd = resolveBackupFilesCwd(env),
  restoreToDisk = true,
} = {}) {
  if (!db || typeof db.query !== "function") {
    return { recovered: 0, stillMissing: 0, recoveredPaths: [], missingPaths: [] };
  }
  const referenced = await listReferencedUploads(db, { cwd, roots: DEFAULT_ROOTS });
  let missing = referenced.filter((entry) => entry.missing);
  if (!missing.length) {
    return { recovered: 0, stillMissing: 0, recoveredPaths: [], missingPaths: [] };
  }

  const parsers = loadArchiveParsers();
  const recoveredPaths = [];
  const rows = await listRecentSuccessfulDsbRows(db, { env });
  for (const row of rows) {
    if (!missing.length) break;
    let payload = await loadBackupPayload(db, row.id);
    if (!payload || (typeof payload.length === "number" && !payload.length)) {
      payload = null;
      continue;
    }
    const packedFiles = parsePackedFiles(
      Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
      env,
      parsers
    );
    payload = null;
    for (const packed of packedFiles) {
      const verified = decodeVerifiedPackedFile(packed);
      if (!verified) continue;
      const target = matchPackedToMissing(verified, missing);
      if (!target) continue;
      const relativePath = target.relativePath || verified.relativePath;
      const stored = await persistRecoveredBytes(
        db,
        { ...verified, relativePath },
        { cwd, restoreToDisk }
      );
      if (!stored) continue;
      recoveredPaths.push(relativePath);
      missing = missing.filter((entry) => entry !== target);
    }
  }

  const still = (await listReferencedUploads(db, { cwd, roots: DEFAULT_ROOTS })).filter((entry) => entry.missing);
  return {
    recovered: recoveredPaths.length,
    stillMissing: still.length,
    recoveredPaths,
    missingPaths: still.map((entry) => entry.relativePath || entry.storedName || "unknown"),
  };
}

module.exports = {
  ARCHIVE_LIMIT,
  RENDER_ARCHIVE_LIMIT,
  archiveLimit,
  recoverMissingUploads,
  listRecentSuccessfulDsbRows,
  loadBackupPayload,
  decodeVerifiedPackedFile,
  parsePackedFiles,
};
