# Isn't Agent on npm

## Create a project

Use Node.js 24 or later and a new folder name. The first run needs no API key or database.

```sh
npm create @isntltd/agent@latest my-agent
cd my-agent
npm install
npm test
npm start
```

The starter selects `stock-rule-v1` and prints `Order 8 boxes.` Its [README](create-agent/template/README.md) shows how to change the count and stream an explanation from a local model.

## Use the SDK in an existing project

Run `npm install @isntltd/agent` and try the [local streaming example](agent/README.md#run-a-local-turn). Both packages use the same version, set in [the SDK build](agent/build.mjs). Neither package has runtime dependencies.

- [`@isntltd/agent`](agent/README.md) exports the model routing API, provider adapters, schema checks, delegation and the turn journal. It includes compiled ES modules and TypeScript declarations.
- [`@isntltd/create-agent`](create-agent/README.md) writes a private TypeScript project that depends on that exact SDK version. The local example runs without credentials and can stream an explanation from a loopback model server.

Use the [source checkout](../README.md) for the scoped job service, application SDK, review flows, database setup, browser UI, evaluation harness and reference application. These stay outside both tarballs.

## Test the release locally

Run these commands from the repository root with the Node version in `.nvmrc` and `tar` on your path.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test distribution/agent/package.test.mjs distribution/release.test.mjs
```

The tests build and pack each package into a disposable directory. They check the installed exports, declarations and README example. A temporary registry on loopback serves only the two tarballs. The test runs the actual `npm create` command with an empty cache, checks the installed integrity, reinstalls offline, runs the new project's tests and exercises streaming with a simulated endpoint. It also checks path refusal and existing files. No registry login or live model is needed.

## Prepare a release

Use a clean checkout of the reviewed commit. Choose a new output directory. The build stages explicit files only, copies the MIT license, and checks each archive's inventory and SHA-512 integrity. The root workspace stays private.

```sh
out="$(mktemp -d)/packages"
node distribution/pack.mjs "$out"
cat "$out/inventory.json"
for file in "$out"/*.tgz; do
  npm publish --dry-run --ignore-scripts --access public --registry=https://registry.npmjs.org/ "$file"
done
```

Inspect the complete inventory, versions and dry runs before releasing. Keep the exact verified archives and their integrity values. The script never publishes. Verify the publishing account owns the intended scope and check both package names and versions on npm. If a version already exists, compare its integrity before taking any action.

After approval, publish the verified SDK archive first with public access. Confirm its version and `dist.integrity` on the registry match `inventory.json` and that an anonymous download matches the archive before publishing the initializer. Repeat the checks for the initializer. Verify the `latest` tag on each package, then [create a project](#create-a-project) from an empty directory with a fresh npm cache.
