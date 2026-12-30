export function slotAvailabilityCaption(slot) {
  if (!slot || slot.bookable) return "";
  if (slot.availabilityLabel) return slot.availabilityLabel;
  if (["booked", "full"].includes(slot.status)) return "Fully booked";
  return "Unavailable";
}
