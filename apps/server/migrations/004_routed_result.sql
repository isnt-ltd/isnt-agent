-- Additive: old v1 turns have no routed result and keep their existing wire shape.
ALTER TABLE turns ADD COLUMN routed_result jsonb;
ALTER TABLE turns ADD CONSTRAINT turns_routed_result_kind CHECK
  (routed_result IS NULL OR
    (jsonb_typeof(routed_result) = 'object' AND routed_result->>'kind' IN ('structured','refusal','tool-calls')));
