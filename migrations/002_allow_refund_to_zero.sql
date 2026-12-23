-- Refunding a failed first generation returns the counter to zero.
ALTER TABLE daily_usage
    DROP CONSTRAINT daily_usage_used_check,
    ADD CONSTRAINT daily_usage_used_check CHECK (used BETWEEN 0 AND 5);
