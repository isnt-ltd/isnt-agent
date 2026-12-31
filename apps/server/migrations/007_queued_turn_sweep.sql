-- The owner's periodic recovery scan pages through queued IDs only.
CREATE INDEX turns_queued_id ON turns(id) WHERE status = 'queued';
