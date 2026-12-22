BEGIN;

CREATE TABLE daily_usage (
    user_id text NOT NULL CHECK (char_length(user_id) BETWEEN 1 AND 256),
    utc_day date NOT NULL,
    used smallint NOT NULL CHECK (used BETWEEN 1 AND 5),
    PRIMARY KEY (user_id, utc_day)
);

CREATE TABLE generations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id text NOT NULL CHECK (char_length(user_id) BETWEEN 1 AND 256),
    prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 2000),
    result text NOT NULL,
    cached boolean NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX history_by_user ON generations (user_id, created_at DESC, id DESC);

COMMIT;
