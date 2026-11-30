-- How long the AI waits before answering a customer message (0 = immediately). Per channel, chosen by the business.
ALTER TABLE channels ADD COLUMN reply_delay_seconds integer NOT NULL DEFAULT 0 CHECK (reply_delay_seconds BETWEEN 0 AND 1800);
