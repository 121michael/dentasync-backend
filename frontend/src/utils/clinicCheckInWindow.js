const CHECK_IN_CLOSE = "18:00";
const DEFAULT_TIMEZONE = "Asia/Manila";

function toMinutes(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function clinicClock(now = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone || DEFAULT_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type) => Number(parts.find((part) => part.type === type)?.value);
  return { minutes: value("hour") * 60 + value("minute"), seconds: value("second") || 0 };
}

export function evaluateClinicCheckInWindow({
  now = new Date(),
  timeZone = DEFAULT_TIMEZONE,
  open = "09:00",
  closed = false,
  checkInClose = CHECK_IN_CLOSE,
} = {}) {
  if (closed) {
    return { ok: false, message: "The clinic is closed today. Check-in is not available." };
  }
  const clock = clinicClock(now, timeZone);
  const nowSec = clock.minutes * 60 + clock.seconds;
  const openSec = (toMinutes(open) ?? 9 * 60) * 60;
  const closeSec = (toMinutes(checkInClose) ?? 18 * 60) * 60;
  if (nowSec < openSec) {
    return { ok: false, message: "Walk-in check-in is not open yet." };
  }
  if (nowSec > closeSec) {
    return { ok: false, message: "Walk-in check-in closed at 6:00 PM. Please come back during clinic hours." };
  }
  return { ok: true, message: null };
}

export { CHECK_IN_CLOSE, DEFAULT_TIMEZONE as CLINIC_TIMEZONE };
