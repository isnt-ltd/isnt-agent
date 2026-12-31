# Temporal runtime fixture

This package provides synthetic fixtures for durable admission, review and effect recovery. The identities and destination are local test fixtures; they are not production authentication or integrations. Use synthetic data only.

Install and run the local package checks from the repository root:

```sh
npm ci --prefix runtime-fixture
npm --prefix runtime-fixture test
```

For the scoped service, its application interfaces and local launch instructions, see the [run-service guide](run-service/README.md). For telemetry boundaries, see [observability](observability/README.md).

The fixture uses stable operation identities and receipt lookup to exercise recovery after uncertain outcomes. A missing receipt is not proof that an external write failed. A real installation must qualify its destination, identity, infrastructure and recovery behavior independently.
