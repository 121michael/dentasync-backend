"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { describeFileCoverage } = require("../services/backupFiles");

test("missing referenced files keep the backup incomplete", () => {
  const coverage = describeFileCoverage({
    included: [{ relativePath: "uploads/patient-portal/a.png", included: true, sha256: "abc", contentBase64: "QQ==" }],
    omitted: [{ relativePath: "uploads/patient-portal/b.png", reason: "missing_referenced_file", recordId: "9" }],
  });
  assert.equal(coverage.status, "incomplete");
  assert.equal(coverage.omittedCount, 1);
  assert.equal(coverage.referencedCount, 2);
  assert.equal(coverage.coveragePercent, 50);
});
