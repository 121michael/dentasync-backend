"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  inProcessBackupScheduleEnabled,
  backupScheduleBootDelayMs,
} = require("../services/backupRecovery");

test("Render skips in-process scheduled backups unless explicitly enabled", () => {
  assert.equal(inProcessBackupScheduleEnabled({}), true);
  assert.equal(inProcessBackupScheduleEnabled({ RENDER: "true" }), false);
  assert.equal(inProcessBackupScheduleEnabled({ RENDER: "true", BACKUP_IN_PROCESS_SCHEDULE: "true" }), true);
  assert.equal(inProcessBackupScheduleEnabled({ BACKUP_IN_PROCESS_SCHEDULE: "false" }), false);
});

test("Render delays the first in-process scheduled backup when that timer is enabled", () => {
  assert.equal(backupScheduleBootDelayMs({}), 20_000);
  assert.equal(backupScheduleBootDelayMs({ RENDER: "true" }), 10 * 60 * 1000);
  assert.equal(backupScheduleBootDelayMs({ BACKUP_SCHEDULE_BOOT_DELAY_MS: "1500" }), 1500);
});
