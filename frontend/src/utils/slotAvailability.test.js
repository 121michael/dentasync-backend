import assert from "node:assert/strict";
import test from "node:test";
import { slotAvailabilityCaption } from "./slotAvailability.js";

test("bookable slots have no caption", () => {
  assert.equal(slotAvailabilityCaption({ bookable: true, status: "available" }), "");
});

test("a full start time is fully booked", () => {
  assert.equal(slotAvailabilityCaption({ bookable: false, status: "booked" }), "Fully booked");
});

test("a blocked start time shows the required segment that is full", () => {
  assert.equal(
    slotAvailabilityCaption({
      bookable: false,
      status: "available",
      availabilityLabel: "10:00 AM fully booked",
    }),
    "10:00 AM fully booked"
  );
});

test("clinic-closed or past starts stay unavailable", () => {
  assert.equal(slotAvailabilityCaption({ bookable: false, status: "unavailable" }), "Unavailable");
});
