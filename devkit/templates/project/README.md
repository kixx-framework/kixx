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

## Plugins

A plugin adds a feature to your app, such as the document store. Install one, with every plugin it depends on:

```
kixx-dev add doc-store
```

It copies the plugin into `plugins/doc-store/`, rewrites the generated files, adds the names of the plugin's Cloudflare resources to `cloudflare-config.jsonc` when you have one, and records the plugin in `kixx.lock.json`. Then it lists what is left to do. Commit what it wrote.

To take it out again:

```
kixx-dev remove doc-store
```

It deletes `plugins/doc-store/`, and rewrites the generated files and the lockfile. It leaves the plugin's config, its stored data, its Cloudflare resources, and its secrets, and lists them for you to clean up.

## Secrets

Development secrets go in `.env.development.secrets`, which git ignores. `example.env.secrets` lists every secret the app reads. Never put a secret in a tracked file. `example.env` explains the non-secret settings.

`.kixx/config.json` is committed: it records your environments. Nothing else in `.kixx/` is committed. Git ignores the rest of that directory, `.kixx/secrets.json` included.

## Deploy and publish

An environment is a named deployment of one git branch. This project starts with `production`, which deploys `main`. `kixx-dev env list` shows your environments.

1. Set up the environment, with the address your site answers at:

   ```
   kixx-dev env create production --origin https://www.example.com
   ```

   It records the site origin in `.kixx/config.json` and creates `.env.production`. Commit both.

2. Make a deploy key:

   ```
   kixx-dev deploy-key generate
   ```

   It prints a key and its hash once, and saves neither. Keep the key where `kixx-dev` reads it: the `KIXX_DEPLOY_KEY` environment variable, or `app.environments.production.deployKey` in `.kixx/secrets.json`. Set the hash in the server's secrets, as `DEPLOY_KEY_HASH`.

3. Publish your content to the running site:

   ```
   kixx-dev publish -e production
   ```

   It needs a clean working tree, and a commit that is pushed to the environment's branch on the git remote `origin`. It works when the commit has the same code as the running site. Deploy a commit that changes code as below.

To deploy on a Node.js or Deno host, for the first publish to a new site and for every commit that changes code:

1. On the host, check out the environment's branch.
2. Set `.env.production` and its secrets in `.env.production.secrets`, `DEPLOY_KEY_HASH` among them.
3. Stage the content for the next build, with a build id of your choice:

   ```
   kixx-dev publish -e production --build-id <id>
   ```

4. Restart the server with `BUILD_ID=<id>`.

To see what was published and what the site is serving, run `kixx-dev release list -e production`. In an emergency, `kixx-dev release assign <release-id> -e production` points the running site back at a Release it served before.

To deploy on Cloudflare, create the environment's Worker once with `kixx-dev cloudflare provision -e production` (it makes the deploy key and sets its hash when you have none), commit and push what it changed, then run:

```
kixx-dev deploy -e production
```

It deploys the checked-out commit: its code and its content together. When the commit changes only content, it publishes the content and uploads no code.

Every command explains itself with `--help`.

## The lockfile

`kixx.lock.json` records the Kixx version this project was written from, the plugins `kixx-dev` installed, and a hash of every file of Kixx and of those plugins. You may edit those files. `kixx-dev remove` compares a plugin's files with the lockfile, and asks for `--force` before it deletes a plugin you changed. `kixx-dev upgrade` will use the lockfile to merge a new Kixx version with your changes. Commit it with the files it records.
