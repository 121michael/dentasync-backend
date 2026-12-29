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
    /starting up/i.test(message) ||
    /service temporarily unavailable/i.test(message)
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

async function applyQueueSmsCalledApproachingSchema(database = db) {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "065_queue_sms_called_approaching.sql"),
    "utf8"
  );
  if (database === db) {
    await queryWithRetry(sql);
  } else {
    await database.query(sql);
  }
  return { file: "065_queue_sms_called_approaching.sql" };
}

async function migrate() {
  const result = await applyQueueSmsCalledApproachingSchema(db);
  console.log(`Applied migrations/${result.file}`);
}

async function rollback() {
  await db.query(
    fs.readFileSync(
      path.join(__dirname, "..", "migrations", "065_queue_sms_called_approaching_rollback.sql"),
      "utf8"
    )
  );
  console.log("Reversed migrations/065_queue_sms_called_approaching_rollback.sql");
}

if (require.main === module) {
  const reversing = process.argv.includes("--rollback");
  (reversing ? rollback() : migrate())
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(
        reversing ? "Queue SMS trigger rollback failed:" : "Queue SMS trigger migration failed:",
        error.message
      );
      process.exit(1);
    });
}

module.exports = { migrate, rollback, applyQueueSmsCalledApproachingSchema };
