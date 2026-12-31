# ADR: Durable execution

Temporal provides durable workflow execution for the scoped runtime. PostgreSQL stores admission, event projections, review decisions and the transactional outbox. Temporal owns workflow progress; the application database must not independently schedule the same run.

Keep workflow code deterministic and place external I/O in activities. Use stable operation identities, persist a start marker before dispatch, and bind review to the exact current proposal. After an uncertain write, reconcile against independently verified receipt evidence before retrying. An absent receipt is not proof of failure; an adapter must define its own idempotency and recovery contract.

The local fixtures exercise these boundaries with synthetic data. They do not qualify an installation's scheduler, database, identity provider or destination. Test replay, worker loss, expired or revoked authority and ambiguous effects on the actual deployment profile. See the [scoped service](../../runtime-fixture/run-service/README.md) and [reviewed capabilities](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md).
