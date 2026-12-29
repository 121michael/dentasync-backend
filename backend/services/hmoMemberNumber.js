"use strict";

const HMO_MEMBER_NUMBER_MAX = 120;
const HMO_MEMBER_NUMBER_MESSAGE = "HMO member number must contain digits only.";

function memberNumberError(message = HMO_MEMBER_NUMBER_MESSAGE) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function normalizeHmoMemberNumber(value, { maxLength = HMO_MEMBER_NUMBER_MAX, allowLegacy = null } = {}) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    throw memberNumberError("HMO member number must be sent as text so leading zeros are kept.");
  }
  if (typeof value !== "string") {
    throw memberNumberError();
  }
  const text = value.trim();
  if (!text) return null;
  const clipped = text.slice(0, maxLength);
  if (/^\d+$/.test(clipped)) return clipped;
  if (allowLegacy != null && clipped === String(allowLegacy).trim()) return clipped;
  throw memberNumberError();
}

module.exports = {
  HMO_MEMBER_NUMBER_MAX,
  HMO_MEMBER_NUMBER_MESSAGE,
  normalizeHmoMemberNumber,
};
