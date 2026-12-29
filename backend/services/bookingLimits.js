"use strict";

const fs = require("fs");
const path = require("path");

const MIGRATION_FILE = "069_appointment_booking_limits.sql";
const MAX_PATIENT_CANCELLATIONS = 3;
const ACTIVE_BOOKING_MESSAGE =
  "You already have an existing appointment. Please contact the clinic if you have any concerns.";
const CANCEL_LIMIT_MESSAGE =
  "You have reached the maximum number of cancellations (3). Please contact the clinic if you have any concerns.";
const TERMINAL_STATUSES = ["completed", "cancelled", "rescheduled", "no_show", "not_served"];

function clinicTimeZone() {
  return process.env.CLINIC_TIMEZONE || "Asia/Manila";
}

function bookingError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
    second: pick("second"),
  };
}

function zonedLocalToUtc(year, month, day, timeZone) {
  let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let index = 0; index < 4; index += 1) {
    const parts = zonedParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const wanted = Date.UTC(year, month - 1, day, 0, 0, 0);
    guess += wanted - asUtc;
  }
  return new Date(guess);
}

function clinicMonthBounds(now = new Date(), timeZone = clinicTimeZone()) {
  const parts = zonedParts(now, timeZone);
  const start = zonedLocalToUtc(parts.year, parts.month, 1, timeZone);
  const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
  const nextYear = parts.month === 12 ? parts.year + 1 : parts.year;
  const end = zonedLocalToUtc(nextYear, nextMonth, 1, timeZone);
  return { start, end, timeZone };
}

function formatBookAgainDate(date, timeZone = clinicTimeZone()) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

function monthlyCancelBookingMessage(now = new Date(), timeZone = clinicTimeZone()) {
  const bounds = clinicMonthBounds(now, timeZone);
  return `You've cancelled 3 appointments this month. You can book again starting ${formatBookAgainDate(bounds.end, timeZone)}.`;
}

async function applyAppointmentBookingLimitsSchema(db) {
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_FILE), "utf8"));
  return { file: MIGRATION_FILE };
}

async function lockPatientBooking(client, userId) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [
    "patient-booking-limits",
    String(userId || ""),
  ]);
}

async function findActiveAppointment(client, userId) {
  const result = await client.query(
    `SELECT id, status, appointment_date, appointment_time
     FROM patient_portal_appointments
     WHERE user_id = $1
       AND LOWER(COALESCE(status, 'pending')) <> ALL($2::text[])
     ORDER BY appointment_date DESC, id DESC
     LIMIT 1`,
    [String(userId), TERMINAL_STATUSES]
  );
  return result.rows[0] || null;
}

async function countPatientCancellations(client, userId, now = new Date()) {
  const bounds = clinicMonthBounds(now);
  try {
    const result = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM patient_portal_appointments
       WHERE user_id = $1
         AND status = 'cancelled'
         AND (
           LOWER(COALESCE(cancelled_by_role, '')) = 'patient'
           OR cancellation_reason = 'patient_cancelled'
         )
         AND COALESCE(cancelled_at, updated_at) >= $2
         AND COALESCE(cancelled_at, updated_at) < $3`,
      [String(userId), bounds.start.toISOString(), bounds.end.toISOString()]
    );
    return Number(result.rows[0]?.count) || 0;
  } catch (error) {
    if (error?.code !== "42703") throw error;
    const fallback = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM patient_portal_appointments
       WHERE user_id = $1
         AND status = 'cancelled'
         AND cancelled_by IS NOT NULL
         AND cancelled_by::text = $1::text
         AND updated_at >= $2
         AND updated_at < $3`,
      [String(userId), bounds.start.toISOString(), bounds.end.toISOString()]
    );
    return Number(fallback.rows[0]?.count) || 0;
  }
}

function bookingBlockMessage({ active, cancellationCount, now = new Date() }) {
  if (active) return ACTIVE_BOOKING_MESSAGE;
  if (cancellationCount >= MAX_PATIENT_CANCELLATIONS) return monthlyCancelBookingMessage(now);
  return null;
}

async function summarizeForPatient(db, userId, now = new Date()) {
  const cancellationCount = await countPatientCancellations(db, userId, now);
  const active = await findActiveAppointment(db, userId);
  const canCancel = cancellationCount < MAX_PATIENT_CANCELLATIONS;
  const bookBlockedMessage = bookingBlockMessage({ active, cancellationCount, now });
  const bounds = clinicMonthBounds(now);
  return {
    canBook: !bookBlockedMessage,
    bookBlockedMessage,
    activeAppointmentId: active?.id || null,
    patientCancellationCount: cancellationCount,
    patientCancellationLimit: MAX_PATIENT_CANCELLATIONS,
    bookAgainOn: cancellationCount >= MAX_PATIENT_CANCELLATIONS ? bounds.end.toISOString() : null,
    canCancel,
    cancelBlockedMessage: canCancel ? null : CANCEL_LIMIT_MESSAGE,
  };
}

async function assertCanBook(client, userId, now = new Date()) {
  const active = await findActiveAppointment(client, userId);
  const cancellationCount = active ? 0 : await countPatientCancellations(client, userId, now);
  const message = bookingBlockMessage({ active, cancellationCount, now });
  if (message) throw bookingError(message, 409);
}

async function assertCanPatientCancel(client, userId, now = new Date()) {
  const count = await countPatientCancellations(client, userId, now);
  if (count >= MAX_PATIENT_CANCELLATIONS) throw bookingError(CANCEL_LIMIT_MESSAGE, 409);
}

module.exports = {
  MIGRATION_FILE,
  MAX_PATIENT_CANCELLATIONS,
  ACTIVE_BOOKING_MESSAGE,
  CANCEL_LIMIT_MESSAGE,
  TERMINAL_STATUSES,
  clinicTimeZone,
  clinicMonthBounds,
  formatBookAgainDate,
  monthlyCancelBookingMessage,
  bookingBlockMessage,
  applyAppointmentBookingLimitsSchema,
  lockPatientBooking,
  findActiveAppointment,
  countPatientCancellations,
  summarizeForPatient,
  assertCanBook,
  assertCanPatientCancel,
};
