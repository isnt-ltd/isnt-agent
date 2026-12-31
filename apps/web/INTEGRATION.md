# Web integration

The `@isnt/web` workspace provides the browser interface. See the [web guide](README.md) for setup and embedding. The API adapter creates sessions, submits turns, replays per-turn events and sends cancellation and review commands. Active snapshots without an atomic event cursor and output are rebuilt by replay from the beginning.

`VITE_CHAT_ENABLED=false` disables chat. `VITE_REVIEW_ENABLED=false` removes review controls; server-side review policy remains authoritative. The teaching interface does not provide authentication.
