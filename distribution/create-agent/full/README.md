# Your Isn't Agent application

Run `npm install`, `npm test` and `npm start` with Node.js 24 or later. The local stock example needs no credentials. It prints `Using stock-rule-v1` followed by `Order 8 boxes.`

- Edit `agent.ts` to change the local turn. Run `npm start -- --explain` with a loopback model server configured in `explain.ts`.
- Edit `application.ts` to change the scoped report, schemas and admission policy. Its test exercises the module locally and refuses a different tenant, a changed digest and invalid input. It places no orders.
- Run `npm run doctor` for local prerequisites and `npm run eval:verify` to check the bundled synthetic evaluation suite.

All framework packages are installed. Import React components and styles from `@isntltd/react` in your browser build. The teaching API in `@isntltd/server` is for loopback synthetic data. A durable host needs PostgreSQL, Temporal, authenticated identity and explicit authorization. The starter launches none of these services. See the [package guide](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution) for integration points.
