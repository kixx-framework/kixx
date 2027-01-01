Kixx Usage Docs
===============

Documentation for developers and agents running a Kixx App and using
`kixx-dev`, the command line tool from the Kixx Devkit.

Kixx App
--------

- [Configuration](kixx-app/configuration.md) — where settings and secrets
  go, environments, dotenv files, job queue settings, and what a Cloudflare
  deployment expects.
- [Content](kixx-app/content.md) — where content lives, the checks it must
  pass before it becomes a Release, declaring a template helper, and
  collisions with plugin content.
- [Media](kixx-app/media.md) — the site's images: using them in a page, what
  can be uploaded, and sharing them between environments.
- [Publishing API](kixx-app/publishing-api.md) — publish and roll back site
  content as immutable Releases assigned to builds. It is the HTTP API that
  [`kixx-dev publish`](kixx-dev/publish.md) and
  [`kixx-dev release`](kixx-dev/release.md) speak for you.
- [Admin API](kixx-app/admin-api.md) — data migrations, media upload, background jobs,
  and admin invites.
- [Administrative Data API](kixx-app/admin-data-api.md) — version-checked
  direct access to registered application records.

`kixx-dev` (the Kixx CLI)
-------------------------

Kixx 7 is in prerelease. Install with `npm install -g kixx-dev@alpha`
(Node.js 24+), or with Deno 2.8+:

```
deno install -g -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@^7.0.0-alpha
```

Or create a project without installing it:
`npm create kixx@alpha my-site` (options after `--`), or
`deno run -A jsr:@kixx/dev@^7.0.0-alpha new my-site`. Deno caches JSR's
package metadata; add `--reload` to pick up a newer prerelease.

Every command has `--help` and `--json`. See the
[devkit README](../devkit/README.md) for what each Deno permission is for.

- [Commands](kixx-dev/commands.md) — every command and whether it is
  available in this version, `kixx-dev generate`, `--help`, `--json` and its
  output, and the exit codes.
- [Configuration](kixx-dev/configuration.md) — how a project is found, the
  supported project versions, the `.kixx` settings layers and which of their
  files go in git, and the project files the CLI reads.
- [`kixx-dev new`](kixx-dev/new.md) — create a project: the skeleton, core,
  the 2027 Theme, and the lockfile, committed on `main`, with its dev
  dependencies installed. It needs `git` 2.28 or later.
- [`kixx-dev add`](kixx-dev/add.md) — install a plugin and the plugins it
  depends on: what it writes, what is left to do, running it again, and
  what it refuses.
- [`kixx-dev remove`](kixx-dev/remove.md) — remove a plugin's code: what it
  deletes, what it leaves and how to clean that up, the two refusals,
  `--force`, and a plugin of your own.
- [`kixx-dev dev`](kixx-dev/dev.md) — run the app locally. It restarts when
  code changes, and shows content changes without a restart.
- [`kixx-dev local`](kixx-dev/local.md) — throwaway local instances with
  their own port, secrets, and data.
- [`kixx-dev check`](kixx-dev/check.md) — check your content and list every
  problem and every page.
- [`kixx-dev routes`](kixx-dev/routes.md) — list your project's routes
  without starting your app.
- [`kixx-dev render`](kixx-dev/render.md) — print the HTML your working
  tree renders for one page.
- [`kixx-dev env`](kixx-dev/env.md) — environments: the git branch and the
  site origin of each, where they and the deploy key are recorded,
  `kixx-dev env create`, and `kixx-dev env list`.
- [`kixx-dev cloudflare`](kixx-dev/cloudflare.md) — `kixx-dev cloudflare
  provision`: create or verify an environment's Worker, KV namespaces, D1
  databases, R2 buckets, secrets, workers.dev, and custom domain; the API token and its
  permissions, the account id, and everything it refuses.
- [`kixx-dev secrets`](kixx-dev/secrets.md) — `kixx-dev secrets set` and
  `kixx-dev secrets rotate`: put one of your app's secrets on an
  environment's Worker, with the value from stdin, a prompt, or a dotenv
  file; the version check and exit `22`.
- [`kixx-dev deploy-key`](kixx-dev/deploy-key.md) — the deploy key and its
  hash: `kixx-dev deploy-key generate`, where each of the two goes, and
  `kixx-dev deploy-key rotate`, which replaces the key on Cloudflare.
- [`kixx-dev publish`](kixx-dev/publish.md) — publish your content to an
  environment, or stage it for a build; every reason a publish is refused
  and what to do; `--dry-run`, `--force`, use in CI, and undoing a publish.
- [`kixx-dev deploy`](kixx-dev/deploy.md) — deploy a commit to an
  environment on Cloudflare, code and content together: the three kinds of
  deploy, what the upload holds, every reason a deploy is refused and what
  to do, `--dry-run`, and use in CI.
- [`kixx-dev release`](kixx-dev/release.md) — `kixx-dev release list`: what
  has been published and what the site is serving; and
  `kixx-dev release assign`: the emergency rollback, which Releases it can
  go back to, and how to make it last.
- [`kixx-dev media`](kixx-dev/media.md) — `kixx-dev media upload`: send
  images to an environment's site and get the path of each one; several
  files, the dev server, and a file the site refuses.
- [`kixx-dev admin`](kixx-dev/admin.md) — `kixx-dev admin migrations`: list
  the migrations an environment's app declares and run them one batch at a
  time with the deploy key; dry runs, `--force`, and what each refusal
  means. And `kixx-dev admin jobs`: list background jobs and schedules, show
  one job, and retry a failed one.
