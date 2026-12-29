"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

test("production start applies the queue SMS Called/approaching columns", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.match(pkg.scripts["start:prod"], /migrate-queue-sms-called-approaching/);
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "065_queue_sms_called_approaching.sql"),
    "utf8"
  );
  assert.match(sql, /queue_sms_called_sent_at/);
  assert.match(sql, /queue_sms_approaching_sent_at/);
});
