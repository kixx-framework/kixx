# kixx-app

A web site built with [Kixx](https://www.kixx.dev). You need Node.js 24 or later, or Deno 2.8 or later, git, and `kixx-dev`.

## Run it

```
kixx-dev dev
```

Then open http://localhost:2026. The app restarts when you change its code.

## Test and lint

```
node run-tests.js
deno run -A run-tests.js
node run-linter.js
```

Tests live in `test/`. The dev dependencies (kixx-test, kixx-assert, and kixx-linting) install with `npm install` or `deno install`.

## Check your content and routes

- `kixx-dev check` lists every problem in your content and every page.
- `kixx-dev routes` lists your routes without starting the app.
- `kixx-dev render <path>` prints the HTML one page renders.

## Generated files

Files named `*.generated.js`, and `example.env.secrets`, are written from the plugin manifests and `app/app.json`. Don't edit them. After you change a manifest, run `kixx-dev generate` and commit what it writes.

## Secrets

Development secrets go in `.env.development.secrets`, which git ignores. `example.env.secrets` lists every secret the app reads. Never put a secret in a tracked file. `example.env` explains the non-secret settings.

## Deploy and publish

Coming in a later kixx-dev release:

- `kixx-dev deploy -e <environment>` deploys the app to Cloudflare.
- `kixx-dev publish -e <environment>` publishes content only, or to the Node.js host.

The Cloudflare sections apply when the project targets Cloudflare (it has a `cloudflare-config.jsonc`).

## The lockfile

`kixx.lock.json` records the Kixx version this project was written from, its plugins, and a hash of every file under `kixx/` and `plugins/`. You may edit those files: the lockfile is never checked. `kixx-dev upgrade` will use it to merge a new Kixx version with your changes.
