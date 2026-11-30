-- Employee description / personality can now hold long instructions (up to 20,000 characters each).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conname, a.attname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'ai_employees'::regclass AND c.contype = 'c' AND a.attname IN ('description', 'personality')
  LOOP
    EXECUTE format('ALTER TABLE ai_employees DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE ai_employees ADD CONSTRAINT ai_employees_description_len CHECK (char_length(description) <= 20000);
ALTER TABLE ai_employees ADD CONSTRAINT ai_employees_personality_len CHECK (char_length(personality) <= 20000);
