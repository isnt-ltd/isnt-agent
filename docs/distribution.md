# Using and distributing Isn't Agent

The framework contains the TypeScript application SDK and scoped runtime, the CLI, shared contracts, model routing, tool and telemetry adapters, evaluation utilities and example user interfaces. The region and packing-label examples exercise the supported host boundaries. Pool Shark is a reference consumer with its own dependencies and build. Applications supply their own identity, policy, storage, credentials and data.

## Available from this checkout

Run the [quickstart](developers/quickstart.md) directly in a clone. For a project that needs to modify the framework, use `npm run generate -- --source --out ../my-agent --name my-agent`. This copies the framework and license notices with a file inventory. Reference applications under `agents/` stay outside that export. Running the generator without `--source` creates a configuration bundle only.

Use a clean checkout for distribution. Verify the copied files and hashes in `source-manifest.json`. Keep the MIT notice, font notices and applicable dependency notices with redistributed builds. The shared runtime release includes an integrity manifest and a CycloneDX software bill of materials. Run `node scripts/prepare-shared-release.mjs --verify .` in an extracted candidate before installing its dependencies.

## npm packages

The release tooling builds `@isntltd/agent` and `@isntltd/create-agent` together. The first package exposes model routing, provider adapters, delegation and replay. The initializer generates a TypeScript project pinned to the same SDK version. The scoped service and Pool Shark use the source checkout. The local workspace packages remain private.

With Node.js 24 or later, use `npm create @isntltd/agent@latest my-agent` to create a project or `npm install @isntltd/agent` to add the SDK to an existing project. The [package guide](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution#create-a-project) walks through the first run. Maintainers can [test both archives locally](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution#test-the-release-locally) with a temporary registry.
