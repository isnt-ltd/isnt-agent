# ADR: Observability and security

The host owns authentication, authorization, telemetry policy and the handling of sensitive data. The model can propose actions; host code must validate the principal, tenant, operation and current proposal before an effect is authorized. Use bounded metadata for operational signals and avoid sending prompts, credentials, source content or tool results to telemetry by default.

Telemetry must not block an action when a sink is unavailable. Validate instrumentation, access controls, retention and alert behavior for each installation. Provider integrations and observability vendors require their own data handling review. See the [telemetry integration](../../packages/telemetry/INTEGRATION.md) and [local observability fixture](../../runtime-fixture/observability/README.md).

Tests should cover denied access, revoked authority, stale proposals, uncertain external effects and recovery. Model quality scores do not establish these properties. Use synthetic fixtures for local testing and qualify real services independently.
