# Using and distributing Isn't Agent

The framework contains the TypeScript application SDK and scoped runtime, the CLI, shared contracts, model routing, tool and telemetry adapters, evaluation utilities and example user interfaces. The region and packing-label examples exercise the supported host boundaries. Pool Shark is a reference consumer with its own dependencies and build. Applications supply their own identity, policy, storage, credentials and data.

## Available from this checkout

Run the [quickstart](developers/quickstart.md) directly in a clone. For a project that needs to modify the framework, use `npm run generate -- --source --out ../my-agent --name my-agent`. This copies the framework and license notices with a file inventory. Reference applications under `agents/` stay outside that export. Running the generator without `--source` creates a configuration bundle only.

Use a clean checkout for distribution. Verify the copied files and hashes in `source-manifest.json`. Keep the MIT notice, font notices and applicable dependency notices with redistributed builds. The shared runtime release includes an integrity manifest and a CycloneDX software bill of materials. Run `node scripts/prepare-shared-release.mjs --verify .` in an extracted candidate before installing its dependencies.

## Planned npm interface

The intended package scope is `@isntltd`. The initializer package `@isntltd/create-agent` will support `npm create @isntltd/agent@latest my-agent`. A generated app should depend on versioned framework packages and own its host code, configuration and tests. Consumers should be able to upgrade those dependencies without copying the repository.

The workspace names here are internal development names. The packages remain marked private while the published entry points, versioning and installer are prepared. Verify a clean install, types, runtime imports and an example application against actual package tarballs before advertising the npm command as available.
