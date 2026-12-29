"use strict";

const fs = require("fs");
const path = require("path");
const db = require("../db");

async function migrate() {
  const sqlPath = path.join(__dirname, "..", "migrations", "060_slot_patient_capacity.sql");
  await db.query(fs.readFileSync(sqlPath, "utf8"));
  console.log("Applied migrations/060_slot_patient_capacity.sql");
  console.log("Each in-hours clock slot now holds up to two active patients.");
  console.log("Walk-ins share those seats with scheduled appointments.");
}

async function rollback() {
  const sqlPath = path.join(__dirname, "..", "migrations", "060_slot_patient_capacity_rollback.sql");
  await db.query(fs.readFileSync(sqlPath, "utf8"));
  console.log("Reversed migrations/060_slot_patient_capacity.sql");
  console.log("The dentist+time unique index is restored. Apply this only when no slot has two active patients.");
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
