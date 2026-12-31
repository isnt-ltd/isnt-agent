CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE turns (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id varchar(128) NOT NULL,
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 8000),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','awaiting_review','completed','cancelled','failed')),
  output text NOT NULL DEFAULT '',
  next_event_id integer NOT NULL DEFAULT 1,
  review jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id, request_id)
);
CREATE INDEX turns_session_created ON turns(session_id, created_at, id);
CREATE UNIQUE INDEX turns_one_active_per_session ON turns(session_id)
  WHERE status IN ('queued','running','awaiting_review');
CREATE TABLE turn_events (
  turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  id integer NOT NULL CHECK (id > 0),
  event text NOT NULL CHECK (event IN ('delta','completed','error','review_required')),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(turn_id, id)
);
