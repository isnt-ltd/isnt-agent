# Run the teaching chat

The teaching app pairs a React client with a local HTTP API and PostgreSQL. Use it to see a single turn stream, pause for review, and reconnect. For background jobs with separate runner and reviewer identities, use the [scoped service quickstart](quickstart.md) instead.

## Start the local demo

From the repository root, start the stack with Docker Engine or Docker Desktop and the Compose plugin.

```sh
docker compose up --build -d
docker compose ps
```

Open the [chat workspace](http://127.0.0.1:8088). Compose publishes the web app on 8088, the API on 3001 and Postgres on 54329, all on loopback. The API applies migrations on startup. If the web app is unavailable, check that those ports are free and inspect `docker compose logs server`. The demo has public local database credentials and no user authentication. Use synthetic data.

1. Send `missing evidence`. The agent asks for evidence. Send `invent evidence` to see the refusal case.
2. Send `[review] Propose a synthetic catalog update`. Reload while the proposal is pending, reject it, then send a corrected proposal as a new `[review]` turn and approve it. The browser remembers the session and the API restores the review from Postgres.
3. Send `/tool demo_lookup` to see a result from a seeded database. Try `/tool compare_screenshots` for two generated PNGs or `/tool ocr_document` for a review before offline text extraction. The host supplies the inputs for these three exact commands.

For a streaming exercise, send `[slow] Explain this synthetic request`. Pause disconnects the reader. Resume reads events after its last cursor. Stop cancels the turn. Completed turns and pending reviews survive a restart. If this API stops mid-generation, it records the interrupted turn as failed and you can retry in a new turn.

Use `docker compose down` to stop the demo and keep its named data volume. Use `docker compose up -d` to start it again.

## Run from source

Use the Node version in [.nvmrc](../../.nvmrc). Keep one API process connected to this demo database. If the Docker app is running, stop its web and API containers before starting the development servers.

```sh
npm ci
docker compose up -d db
docker compose stop server web
DATABASE_URL=postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt npm run dev
```

Open the [Vite workspace](http://127.0.0.1:5173). Vite forwards `/api` to port 3001. Source-mode OCR requires English Tesseract on the host. The Docker server image includes it. The [server API](../../apps/server/API.md) documents sessions, turns, events and review decisions.

## Check the demo

With source dependencies installed and the default Docker stack running, run the workspace checks and HTTP fixtures.

```sh
npm run check
npm run eval -- --base-url http://127.0.0.1:8088
```

The first command typechecks, runs workspace tests, builds and evaluates the API on port 3001. The second runs the HTTP fixtures through the web proxy. Inspect `.artifacts/evals/latest.json` for individual results. For real-model experiments, the [versioned model harness](../../packages/evals/model-harness/README.md) has its own prerequisites, fixtures and opt-in live command.

See [how turns differ from runs](../architecture/overview.md#turns-and-runs) or return to the [developer guides](../README.md).
