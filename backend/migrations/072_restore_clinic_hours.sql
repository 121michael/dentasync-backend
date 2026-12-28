-- Restore the clinic booking window that was replaced by all-day hours.
-- Only the all-day setting row is changed. Branch custom days are left as saved.
-- Weekdays 09:00–16:00. Weekends and holidays 11:00–16:00. Close is exclusive.

UPDATE admin_portal_settings
SET setting_value = jsonb_build_object(
  'weekdayOpen', '09:00',
  'weekdayClose', '16:00',
  'weekendOpen', '11:00',
  'weekendClose', '16:00',
  'holidayOpen', '11:00',
  'holidayClose', '16:00',
  'slotMinutes', COALESCE((setting_value->>'slotMinutes')::int, 30)
),
updated_at = CURRENT_TIMESTAMP
WHERE setting_key = 'clinic_schedule'
  AND setting_value->>'weekdayOpen' = '00:00'
  AND setting_value->>'weekdayClose' IN ('24:00', '22:00')
  AND setting_value->>'weekendOpen' = '00:00'
  AND setting_value->>'weekendClose' IN ('24:00', '22:00');
