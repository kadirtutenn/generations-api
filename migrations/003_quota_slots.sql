-- One row per slot: the primary key and the slot range cap a user's day at five.
-- expires_at is set while a generation is pending and NULL once it is charged.
BEGIN;

CREATE TABLE quota_slots (
    user_id text NOT NULL CHECK (char_length(user_id) BETWEEN 1 AND 256),
    utc_day date NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 5),
    token uuid NOT NULL,
    expires_at timestamptz,
    PRIMARY KEY (user_id, utc_day, slot)
);

INSERT INTO quota_slots (user_id, utc_day, slot, token)
SELECT user_id, utc_day, slot, gen_random_uuid()
FROM daily_usage, generate_series(1, used) AS slot;

DROP TABLE daily_usage;

COMMIT;
