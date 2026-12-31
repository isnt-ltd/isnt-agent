-- Keep the chosen immutable route metadata beside the turn for local audit/replay.
ALTER TABLE turns ADD COLUMN route jsonb;
