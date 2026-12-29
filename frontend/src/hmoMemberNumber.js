export function digitsOnlyMemberNumber(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export function memberNumberAfterPaste(current, pasted) {
  const existing = String(current ?? "");
  const inserted = digitsOnlyMemberNumber(pasted);
  if (/^\d*$/.test(existing)) return `${existing}${inserted}`;
  return inserted || digitsOnlyMemberNumber(existing);
}
