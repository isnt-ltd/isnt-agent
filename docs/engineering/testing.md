# Testing

Use the Node.js version in `.nvmrc` and install dependencies as described in the [root README](../../README.md). Run checks appropriate to the changed boundary, including error, authorization, retry and concurrency cases where relevant. Test user-facing changes through the actual interface and relevant viewport sizes.

| Command                                                        | Scope and prerequisites                                                                                                                            |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                                            | Workspace TypeScript checks                                                                                                                        |
| `npm test`                                                     | Workspace tests                                                                                                                                    |
| `npm run build`                                                | Workspace builds                                                                                                                                   |
| `npm run lint`                                                 | Oxlint correctness checks with a recorded initial findings baseline                                                                                |
| `npm run format:check`                                         | Prettier for source, config and docs changed since the engineering baseline                                                                        |
| `npm run format:changed`                                       | Format those changed files locally                                                                                                                 |
| `npm run test:architecture`                                    | Browser-safe imports and workspace dependency boundary checks                                                                                      |
| `npm run check`                                                | Typecheck, tests, build and HTTP eval against the [running teaching API](../developers/teaching-app.md#check-the-demo)                             |
| `npm run test:scoped-runs`                                     | Scoped service tests using disposable PostgreSQL, local PostgreSQL utilities and OpenSSL                                                           |
| `npm run test:scoped-runs -- --quality-out /absolute/new.json` | Grade fresh captured scoped service observations against the public synthetic case manifest                                                        |
| `npm run test:scoped-browser`                                  | Playwright, Chromium, pinned axe-core, and [scoped browser prerequisites](../../runtime-fixture/run-service/README.md#use-the-scoped-browser-page) |
| `node packages/evals/model-harness/cli.mjs verify`             | Versioned model fixture integrity                                                                                                                  |

The integration workflow records the broader offline CI suite and its prerequisites. The engineering workflow enforces architecture, incremental lint and formatting, high-severity dependency audit, secret scan and scoped browser behavior. The lint baseline records existing findings and blocks both new findings and outdated exemptions. Formatting preserves only the recorded SHA-256 of a legacy unformatted file; changed content must conform. Both checks work in a standalone source scaffold.

The scoped browser check audits credential entry and all 26 captured journey states using the pinned axe-core WCAG A/AA rule tags for versions 2.0, 2.1 and 2.2, explicitly enabling the target-size rule. Every stage must exercise applicable rules with no violations or unresolved checks. It also checks the actual Chromium accessibility tree and keyboard interactions, including the persisted preclaim role-withdrawal outcome and its distinct blocked-effect replay entry. These are automated browser checks. Manual accessibility and assistive technology testing remain separate.

### Reference workspace assistive-technology check

Use the same disposable launcher (`npm run demo:scoped-browser`) in an interactive browser session with the target screen reader enabled. Use synthetic records and distinct runner/reviewer browser contexts, and record the browser, operating system, assistive technology version, candidate revision and observed spoken output privately. The following checks complement the automated browser journey.

| Journey                 | Observable acceptance                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Connect and submit      | Keyboard navigation reaches the credential and submit controls with meaningful names. Focus and the status announcement identify the successful connection and admitted run. The bearer credential is not announced in other page content. |
| Review and revise       | The reviewer hears the revision, proposed value and approval/rejection controls in reading order. A stale revision or denied action has an understandable status announcement and allows recovery by refreshing the run.                   |
| Approve and reopen      | Keyboard approval is bound to the displayed revision. Refresh or reconnect reaches the same receipt. The effect-success and run-success entries are spoken as distinct persisted events in cursor order.                                   |
| Navigate and disconnect | Headings, lists and form labels permit navigation without a pointer. A denied run remains understandable and disclosure-free. Disconnect returns focus to the control for reconnecting.                                                    |

Save the observed focus sequence, announcements, issues and explicit result for each journey along with the browser report; dispose of the launcher afterward. Use the browser and assistive technology actually intended for the installation. A Chromium accessibility tree or axe-core pass supplies separate automated evidence. No interactive assistive-technology pass has been recorded for the current source.

Model-quality claims require the separate [model harness](../../packages/evals/model-harness/README.md), its specified fixtures and qualified runs. Record which checks ran, environment, candidate revision and failures or omissions. Local checks, remote CI, deployment and production behavior each require their own evidence.
