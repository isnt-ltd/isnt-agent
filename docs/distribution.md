# Install or distribute Isn’t Agent

Choose npm to add the framework to an application. Use a source checkout to run the complete examples, change the framework itself, or package a service for deployment.

## npm packages

On Node.js 24 or later, run `npm create @isntltd/agent@latest my-agent` for a dependency-free routing example, or `npm create @isntltd/agent@latest my-app -- --template full` for all the reusable modules. The initializer pins every selected framework dependency to its own version. Run `npm install`, `npm test` and `npm start` in the generated directory.

The [package guide](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution) lists individual installs, package boundaries, prerequisites and release checks. Use `@isntltd/runtime` for the application SDK and authenticated service integration, and `@isntltd/server` for a local teaching API with synthetic data. The host owns authentication and operation-specific authorization. Pool Shark remains a separate reference application. The source workspaces are private to prevent accidental publication of the checkout.

## Generate a local source scaffold

Follow the [source setup](developers/quickstart.md#1-install-and-check) in a clean checkout. From the repository root, choose a new output directory and run

```sh
npm run generate -- --source --out ../my-agent --name my-agent
```

The exporter copies the framework source, lockfiles, license notices, and a `source-manifest.json` inventory of file hashes. It includes eligible uncommitted files. It excludes dependencies, build output, collected evidence, private evaluation inputs, and reference applications under `agents/`. Inspect the inventory before you share the project.

Follow the generated README to install dependencies and run the scoped service. The teaching app’s configuration flags do not disable scoped review. Copied Compose files use fixed project names and ports. Isolate them from existing stacks. Running the generator without `--source` produces only a configuration bundle.

## Verify a release

Keep the MIT notice, font licenses, and applicable dependency notices with redistributed builds. The shared runtime release includes an integrity manifest and a CycloneDX software bill of materials. Run `node scripts/prepare-shared-release.mjs --verify .` in an extracted candidate before installing dependencies.

See the [npm release checks](https://github.com/isnt-ltd/isnt-agent/blob/main/distribution/README.md#test-the-release-locally) and the [framework test guide](engineering/testing.md).
