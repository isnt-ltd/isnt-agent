# Using and distributing Isn't Agent

The framework contains the TypeScript application SDK and scoped runtime, the CLI, shared contracts, model routing, tool and telemetry adapters, evaluation utilities and example user interfaces. The region and packing-label examples exercise the supported host boundaries. Pool Shark is a reference consumer with its own dependencies and build. Applications supply their own identity, policy, storage, credentials and data.

## Available from this checkout

Run the [quickstart](developers/quickstart.md) directly in a clone. For a project that needs to modify the framework, use `npm run generate -- --source --out ../my-agent --name my-agent`. This copies the framework and license notices with a file inventory. Reference applications under `agents/` stay outside that export. Running the generator without `--source` creates a configuration bundle only.

Use a clean checkout for distribution. Verify the copied files and hashes in `source-manifest.json`. Keep the MIT notice, font notices and applicable dependency notices with redistributed builds. The shared runtime release includes an integrity manifest and a CycloneDX software bill of materials. Run `node scripts/prepare-shared-release.mjs --verify .` in an extracted candidate before installing its dependencies.

## npm packages

On Node.js 24 or later, run `npm create @isntltd/agent@latest my-agent` for a dependency-free routing example, or `npm create @isntltd/agent@latest my-app -- --template full` for all the reusable modules. The initializer pins every selected framework dependency to its own version. Run `npm install`, `npm test` and `npm start` in the generated directory.

The [package guide](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution) lists individual installs, package boundaries, prerequisites and release checks. Use `@isntltd/runtime` for the application SDK and authenticated service integration, and `@isntltd/server` for a local teaching API with synthetic data. The host owns authentication and operation-specific authorization. Pool Shark remains a separate reference application. The source workspaces are private to prevent accidental publication of the checkout.
