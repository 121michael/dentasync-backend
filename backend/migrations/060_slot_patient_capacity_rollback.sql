DROP INDEX IF EXISTS patient_portal_appointments_active_patient_slot_uidx;
DROP INDEX IF EXISTS patient_portal_appointments_active_slot_idx;

CREATE UNIQUE INDEX IF NOT EXISTS patient_portal_appointments_active_slot_unique
  ON patient_portal_appointments (dentist_id, appointment_date, appointment_time)
  WHERE status NOT IN ('cancelled', 'no_show', 'rescheduled');
