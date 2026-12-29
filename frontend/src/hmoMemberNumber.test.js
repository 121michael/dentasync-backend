import assert from "node:assert/strict";
import test from "node:test";
import { digitsOnlyMemberNumber, memberNumberAfterPaste } from "./hmoMemberNumber.js";

test("typed and pasted member numbers keep digits and leading zeros", () => {
  assert.equal(digitsOnlyMemberNumber("00123"), "00123");
  assert.equal(digitsOnlyMemberNumber("00 12-3a"), "00123");
  assert.equal(memberNumberAfterPaste("00", "12a3"), "00123");
  assert.equal(memberNumberAfterPaste("MC-1001", "55"), "55");
});
