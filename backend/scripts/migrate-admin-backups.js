"use strict";

const fs = require("fs");
const path = require("path");
const db = require("../db");

async function migrate() {
  const files = ["039_admin_backups.sql", "067_clinic_upload_blobs.sql"];
  for (const file of files) {
    const sqlPath = path.join(__dirname, "..", "migrations", file);
    const sql = fs.readFileSync(sqlPath, "utf8");
    await db.query(sql);
    console.log(`Applied migrations/${file}`);
  }
}

migrate()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Admin backups migration failed:", error.message);
    process.exit(1);
  });
