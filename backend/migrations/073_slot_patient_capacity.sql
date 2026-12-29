-- Timed appointments and accepted walk-ins share each clock slot (max 2 patients).
DROP INDEX IF EXISTS patient_portal_appointments_active_slot_unique;

CREATE INDEX IF NOT EXISTS patient_portal_appointments_active_slot_idx
  ON patient_portal_appointments (dentist_id, appointment_date, appointment_time)
  WHERE status NOT IN ('cancelled', 'no_show', 'rescheduled');

CREATE UNIQUE INDEX IF NOT EXISTS patient_portal_appointments_active_patient_slot_uidx
  ON patient_portal_appointments (user_id, appointment_date, appointment_time)
  WHERE status NOT IN ('cancelled', 'no_show', 'rescheduled')
    AND appointment_time IS NOT NULL;
