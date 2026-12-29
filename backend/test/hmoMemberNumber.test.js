"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { normalizeHmoMemberNumber } = require("../services/hmoMemberNumber");

test("digit member numbers stay strings and keep leading zeros", () => {
  assert.equal(normalizeHmoMemberNumber("001234"), "001234");
  assert.equal(normalizeHmoMemberNumber("  0987  "), "0987");
  assert.equal(normalizeHmoMemberNumber(""), null);
});

test("letters, spaces, and symbols are rejected", () => {
  for (const value of ["MC-1001", "12 34", "12-34", "12.3", "abc"]) {
    assert.throws(() => normalizeHmoMemberNumber(value), /digits only/);
  }
});

test("numeric JSON values are rejected so leading zeros are not dropped", () => {
  assert.throws(() => normalizeHmoMemberNumber(1234), /leading zeros/);
});

test("an unchanged legacy member number can still be saved", () => {
  assert.equal(normalizeHmoMemberNumber("MC-1001", { allowLegacy: "MC-1001" }), "MC-1001");
  assert.throws(() => normalizeHmoMemberNumber("MC-1002", { allowLegacy: "MC-1001" }), /digits only/);
});
