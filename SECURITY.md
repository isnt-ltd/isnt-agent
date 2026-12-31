# Security

Please report suspected vulnerabilities privately to [contact@isnt.ltd](mailto:contact@isnt.ltd?subject=Isnt%20Agent%20security%20report) with the subject “Isn't Agent security report”. Include the affected revision, impact and a minimal reproduction using synthetic data. Omit credentials, private prompts, property records and personal details. Keep exploit details out of public issues.

## Local demonstrations

The teaching app has public local database credentials and no user authentication. Keep it on loopback and use invented data. The scoped fixture creates temporary access tokens for synthetic tenants. Treat their files as secrets. Keep downloaded data, request logs, environment files and evaluation reports outside source control.

## Applications

The host owns authentication, tenant isolation, tool policy and validation. Bind privileged decisions to the authenticated principal, tenant, operation and current proposal revision. Persist authorization and audit evidence. Reconcile uncertain external effects before retrying. See the [security design](docs/adr/observability-security.md) and [database boundary](runtime-fixture/run-service/DATABASE_BOUNDARY.md).

Review identity, retention, recovery and connector permissions before deploying an application. The supplied tests exercise controlled environments. They cannot establish the security of a particular installation.
