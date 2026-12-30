"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const clinicSchedule = require("../services/clinicSchedule");

test("weekdays use 9:00–16:00 and weekends use 11:00–16:00 by default", () => {
  const monday = clinicSchedule.resolveOperatingHours("2026-09-28", null);
  const saturday = clinicSchedule.resolveOperatingHours("2026-09-26", null);
  const sunday = clinicSchedule.resolveOperatingHours("2026-09-27", null);
  assert.equal(monday.source, "weekday");
  assert.equal(monday.open, "09:00");
  assert.equal(monday.close, "16:00");
  assert.equal(monday.compact, "9-4");
  assert.equal(saturday.source, "weekend");
  assert.equal(saturday.open, "11:00");
  assert.equal(sunday.open, "11:00");
  assert.equal(sunday.close, "16:00");
});

test("holiday hours take precedence over weekday hours", () => {
  const hours = clinicSchedule.resolveOperatingHours("2026-09-28", { is_holiday: true, mode: "default" });
  assert.equal(hours.source, "holiday");
  assert.equal(hours.open, "11:00");
  assert.equal(hours.close, "16:00");
  assert.equal(hours.isHoliday, true);
});

test("24:00 is a valid exclusive close instant", () => {
  assert.equal(clinicSchedule.normalizeTime("24:00"), "24:00");
  assert.equal(clinicSchedule.normalizeTime("24:00:00"), "24:00");
  assert.equal(clinicSchedule.toMinutes("24:00"), 24 * 60);
  assert.equal(clinicSchedule.formatClock("24:00"), "12:00 AM");
  assert.equal(clinicSchedule.formatHourRange("00:00", "24:00"), "Open 24 hours");
});

test("explicit custom hours and closures override holidays", () => {
  const custom = clinicSchedule.resolveOperatingHours("2026-09-29", {
    mode: "custom",
    is_holiday: true,
    open_time: "11:00",
    close_time: "16:00",
  });
  const closed = clinicSchedule.resolveOperatingHours("2026-09-29", { mode: "closed", is_holiday: true });
  assert.equal(custom.source, "custom");
  assert.equal(custom.open, "11:00");
  assert.equal(closed.source, "closed");
  assert.equal(closed.closed, true);
});

test("slots are generated inside operating hours and skip booked or unavailable times", () => {
  const hours = clinicSchedule.resolveOperatingHours("2026-09-29", {
    mode: "custom",
    open_time: "11:00",
    close_time: "16:00",
  });
  const times = clinicSchedule.generateSlotTimes(hours.open, hours.close, 30);
  assert.deepEqual(times.slice(0, 2), ["11:00", "11:30"]);
  assert.equal(times.at(-1), "15:30");
  assert.equal(times.includes("16:00"), false);

  const slots = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map([["12:00", "unavailable"]]),
    new Map([["11:00", 1]])
  );
  assert.equal(slots.find((slot) => slot.time === "11:00").bookable, true);
  assert.equal(slots.find((slot) => slot.time === "11:00").bookedCount, 1);
  assert.equal(slots.find((slot) => slot.time === "12:00").status, "unavailable");
  assert.equal(slots.find((slot) => slot.time === "11:30").bookable, true);
  const full = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map(),
    new Map([["11:00", clinicSchedule.SLOT_CAPACITY]])
  );
  assert.equal(full.find((slot) => slot.time === "11:00").bookable, false);
  assert.equal(full.find((slot) => slot.time === "11:00").status, "booked");
  assert.equal(full.find((slot) => slot.time === "11:00").availabilityLabel, "Fully booked");
  assert.equal(clinicSchedule.isSlotBookable(hours, clinicSchedule.DEFAULTS, new Map(), new Map(), "16:00"), false);
  assert.equal(
    clinicSchedule.isSlotBookable({ ...hours, closed: true }, clinicSchedule.DEFAULTS, new Map(), new Map(), "11:00"),
    false
  );
});

test("90-minute starts stay open until a required 30-minute segment reaches capacity 2", () => {
  const hours = { closed: false, open: "09:00", close: "16:00" };
  const oneAtTen = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map(),
    new Map([["10:00", 1]]),
    0,
    90
  );
  assert.equal(oneAtTen.find((slot) => slot.time === "09:00").bookable, true);
  assert.equal(oneAtTen.find((slot) => slot.time === "09:30").bookable, true);
  assert.equal(oneAtTen.find((slot) => slot.time === "10:00").bookable, true);
  assert.equal(oneAtTen.find((slot) => slot.time === "10:00").status, "available");

  const twoAtTen = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map(),
    new Map([["10:00", 2]]),
    0,
    90
  );
  assert.equal(twoAtTen.find((slot) => slot.time === "09:00").bookable, false);
  assert.equal(twoAtTen.find((slot) => slot.time === "09:00").status, "available");
  assert.equal(twoAtTen.find((slot) => slot.time === "09:00").availabilityLabel, "10:00 AM fully booked");
  assert.equal(twoAtTen.find((slot) => slot.time === "09:30").availabilityLabel, "10:00 AM fully booked");
  assert.equal(twoAtTen.find((slot) => slot.time === "10:00").status, "booked");
  assert.equal(twoAtTen.find((slot) => slot.time === "10:00").availabilityLabel, "Fully booked");
  assert.equal(twoAtTen.find((slot) => slot.time === "10:30").bookable, true);
});

test("past start times are unavailable without marking an empty slot fully booked", () => {
  const hours = { closed: false, open: "09:00", close: "16:00" };
  const now = new Date("2026-12-31T04:10:00.000Z");
  const slots = clinicSchedule.buildSlots(hours, clinicSchedule.DEFAULTS, new Map(), new Map(), 0, 30, {
    scheduleDate: "2026-12-31",
    now,
  });
  assert.equal(slots.find((slot) => slot.time === "09:00").bookable, false);
  assert.equal(slots.find((slot) => slot.time === "09:00").availabilityLabel, "Unavailable");
  assert.equal(slots.find((slot) => slot.time === "12:30").bookable, true);
});
