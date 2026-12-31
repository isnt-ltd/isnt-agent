ALTER TABLE turns ADD COLUMN tool_proposal jsonb;
ALTER TABLE turns ADD COLUMN routing_sequence integer NOT NULL DEFAULT 0;
ALTER TABLE turn_events DROP CONSTRAINT turn_events_event_check;
ALTER TABLE turn_events ADD CONSTRAINT turn_events_event_check CHECK
  (event IN ('delta','completed','error','review_required','tool_requested','tool_started','tool_result','tool_refused','route_selected','usage'));
CREATE TABLE routing_checkpoints (
  turn_id uuid PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision >= 0),
  checkpoint jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
