-- Erinnerungen (Architektur 4.13): reminders.step sind die Tage nach dem Auslöser, nicht die Stelle in der Liste.
-- So bekommt niemand eine Erinnerung doppelt oder verpasst eine, wenn jemand die Tage in den Einstellungen ändert.
ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_step_check;
ALTER TABLE reminders ADD CONSTRAINT reminders_step_check CHECK (step BETWEEN 1 AND 120);
