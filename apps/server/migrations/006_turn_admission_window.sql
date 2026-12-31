-- Only the active search-path namespace is changed. Public model mode binds a
-- dedicated namespace before migrations; no cross-schema admissions are counted.
-- This narrow timestamp index supports the rolling-hour range count without
-- indexing source text, output, or events. History retention is a separate policy.
CREATE INDEX turns_admission_created ON turns(created_at);
