# Engineering standards

Implement behavior at the owning boundary and reuse existing contracts. Validate external input and model output at boundaries, then validate business evidence and authorization in host code. Preserve existing public contracts and persisted data unless the feature explicitly changes them. Document compatibility and migration steps for changed schemas or APIs.

Make operations safe under retries, partial failure and concurrency. Bind external effects to a stable operation and reconcile uncertain results before a retry. Preserve workflow replay compatibility when changing durable workflow logic. Keep authorization and tenant scope explicit and recheck authority at privileged execution. Protect task data and credentials in logs, traces, metrics and fixtures.

Follow existing TypeScript and module conventions. Keep dependencies purposeful and locked. Add a focused test for changed behavior and significant failure modes, and update relevant API, builder or operator documentation in the same change. Use the [architecture overview](../architecture/overview.md), [security policy](../../SECURITY.md) and [testing guide](testing.md) for details.
