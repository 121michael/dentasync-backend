"use strict";

const fs = require("fs");
const path = require("path");
const db = require("../db");

async function migrate() {
  const sqlPath = path.join(__dirname, "..", "migrations", "073_slot_patient_capacity.sql");
  await db.query(fs.readFileSync(sqlPath, "utf8"));
  console.log("Applied migrations/073_slot_patient_capacity.sql");
}

async function rollback() {
  const sqlPath = path.join(__dirname, "..", "migrations", "073_slot_patient_capacity_rollback.sql");
  await db.query(fs.readFileSync(sqlPath, "utf8"));
  console.log("Reversed migrations/073_slot_patient_capacity.sql");
}

if (require.main === module) {
  const reversing = process.argv.includes("--rollback");
  (reversing ? rollback() : migrate())
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(reversing ? "Slot capacity rollback failed:" : "Slot capacity migration failed:", error.message);
      process.exit(1);
    });
}

module.exports = { migrate, rollback };
