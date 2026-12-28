"use strict";

const fs = require("fs");
const path = require("path");
const db = require("../db");

const MAX_ATTEMPTS = 8;

function isPostgresStarting(error) {
  const message = String(error?.message || "");
  const code = String(error?.code || "");
  return (
    code === "57P03" ||
    code === "ECONNREFUSED" ||
    /not yet accepting connections/i.test(message) ||
    /starting up/i.test(message)
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function queryWithRetry(sql) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await db.query(sql);
    } catch (error) {
      lastError = error;
      if (!isPostgresStarting(error) || attempt === MAX_ATTEMPTS) {
        throw error;
      }
      const waitMs = Math.min(1000 * 2 ** (attempt - 1), 16_000);
      console.warn(
        `Postgres is starting (attempt ${attempt}/${MAX_ATTEMPTS}): ${error.message}. Retrying in ${waitMs}ms.`
      );
      await delay(waitMs);
    }
  }
  throw lastError;
}

async function migrate() {
  const files = ["039_admin_backups.sql", "067_clinic_upload_blobs.sql"];
  for (const file of files) {
    const sqlPath = path.join(__dirname, "..", "migrations", file);
    const sql = fs.readFileSync(sqlPath, "utf8");
    await queryWithRetry(sql);
    console.log(`Applied migrations/${file}`);
  }
}

migrate()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Admin backups migration failed:", error.message);
    process.exit(1);
  });
