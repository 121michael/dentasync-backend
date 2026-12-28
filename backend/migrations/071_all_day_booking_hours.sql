-- Booking and walk-in slots are available all day. 24:00 is the exclusive close
-- instant (last 30-minute start is 23:30). RFID check-in follows the same window.

UPDATE admin_portal_settings
SET setting_value = jsonb_build_object(
  'weekdayOpen', '00:00',
  'weekdayClose', '24:00',
  'weekendOpen', '00:00',
  'weekendClose', '24:00',
  'holidayOpen', '00:00',
  'holidayClose', '24:00',
  'slotMinutes', COALESCE((setting_value->>'slotMinutes')::int, 30)
),
updated_at = CURRENT_TIMESTAMP
WHERE setting_key = 'clinic_schedule';

INSERT INTO admin_portal_settings (setting_key, setting_value)
SELECT 'clinic_schedule',
  '{
    "weekdayOpen": "00:00",
    "weekdayClose": "24:00",
    "weekendOpen": "00:00",
    "weekendClose": "24:00",
    "holidayOpen": "00:00",
    "holidayClose": "24:00",
    "slotMinutes": 30
  }'::jsonb
WHERE NOT EXISTS (
  SELECT 1 FROM admin_portal_settings WHERE setting_key = 'clinic_schedule'
);
