-- CHECK must be false, rather than SQL NULL, when a malformed object lacks kind.
ALTER TABLE turns DROP CONSTRAINT turns_routed_result_kind;
ALTER TABLE turns ADD CONSTRAINT turns_routed_result_kind CHECK
  (routed_result IS NULL OR COALESCE(
    jsonb_typeof(routed_result) = 'object' AND routed_result->>'kind' IN ('structured','refusal','tool-calls'), false));
