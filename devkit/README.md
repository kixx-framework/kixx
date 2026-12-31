Kixx Devkit
===========

The `kixx-dev` command: local development, build, and deployment tools for Kixx
applications. In this version it creates a project, regenerates a project's
generated files, runs the app locally with restarts after code changes,
manages throwaway local instances, checks a project's content, lists its
routes, and renders one of its pages. It also sets up environments, makes
deploy keys, provisions an environment on Cloudflare and deploys to it,
publishes content to a running site, shows a site's release history, and
rolls a site back.

Install
-------

Kixx 7 is in prerelease, so install the `alpha`. With Node.js 24 or later:

```
npm install -g kixx-dev@alpha
```

Or with Deno 2.8 or later:

```
deno install -g -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@^7.0.0-alpha
```

To create a project without installing `kixx-dev` first:

```
npm create kixx@alpha my-site
deno run -A jsr:@kixx/dev@^7.0.0-alpha new my-site
```

Under `npm create`, options for `kixx-dev new` go after `--`
(`npm create kixx@alpha my-site -- --yes`). Deno caches JSR's package
metadata, so add `--reload` to pick up a newer prerelease.

You also need `git` 2.28 or later installed. `kixx-dev new` runs it to create
a project's repository and initial commit, which needs a commit identity
(`user.name` and `user.email`). `kixx-dev publish` runs it to check the
commit it publishes, and needs no identity.

The Deno permissions:

- `-R` read and `-W` write: your project's files and the `.kixx` settings and
  instance directories. Reading also covers loading your project's own Kixx
  tooling from its `kixx/` directory and, for `kixx-dev routes` and
  `kixx-dev render`, your app's modules.
- `-N` net: the local devserver, and your site's Publishing API, which
  `kixx-dev publish`, `kixx-dev deploy`, `kixx-dev release list`, and
  `kixx-dev release assign` talk to, and the Cloudflare API, which
  `kixx-dev cloudflare provision`, `kixx-dev secrets`,
  `kixx-dev deploy-key rotate`, and `kixx-dev deploy` talk to. Later, your site's Admin API.
- `-E` env: checking your shell for names that collide with an instance's
  dotenv files, the environment your app's process inherits, and the
  `KIXX_DEPLOY_KEY`, `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID`
  variables.
- `--allow-sys=homedir`: find the `~/.kixx` settings layer.
- `--allow-run`: three things only. `kixx-dev dev` and `kixx-dev local start`
  run your app's `node-server.js` in a child Deno process with `-A`, so this
  grants it full access. `kixx-dev new`, `kixx-dev publish`, and
  `kixx-dev deploy` run your local `git`, and `new` runs `deno install` to install a new project's dev
  dependencies.

No FFI access is needed.

`kixx-dev` runs your project's code in three ways, and no other:

- **The Kixx tooling, in its own process:** `kixx-dev generate`,
  `kixx-dev check`, `kixx-dev routes`, `kixx-dev render`, `kixx-dev dev`,
  `kixx-dev local create`, `kixx-dev local start`, `kixx-dev env create`,
  `kixx-dev deploy-key generate`, `kixx-dev deploy-key rotate`,
  `kixx-dev cloudflare provision`,
  `kixx-dev secrets`, `kixx-dev publish`, `kixx-dev deploy`,
  `kixx-dev release list`, and `kixx-dev release assign` load the Kixx
  tooling from your project's `kixx/` directory.
- **Your app's modules, in its own process:** two commands, and only these,
  import your `app/` code and your plugins. No entry point is imported.
  That code runs under the permissions `kixx-dev` itself was given. So on
  Deno, app or plugin code that needs more than the permissions above fails
  under these two commands, though it runs under `kixx-dev dev`.
  - `kixx-dev routes` imports your `virtual-hosts.js`, and with it your
    routes and handler modules. It starts nothing.
  - `kixx-dev render` imports your `node-registry.generated.js` and
    `app/app.js`, and boots your app with the boot code in your project's
    `kixx/` directory, without listening on a port. The `register` and
    `initialize` hooks of your app and plugins run; `start` hooks never do.
    The app is stopped and closed before the command exits.
- **As a child process:** `kixx-dev dev` and `kixx-dev local start` run your
  app's `node-server.js`. On Deno the child gets full access (`-A`).
- **While writing a new project:** `kixx-dev new` loads the Kixx tooling from
  the `kixx/` directory it has just written, to generate the project's
  registries.

Everything else in a project is read as data.

Upgrade:

```
npm install -g kixx-dev@alpha
deno install -g -f --reload -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@^7.0.0-alpha
```

Check the install with `kixx-dev --version`. Every command has `--help`, and
`kixx-dev --help` lists them all.

Every command also takes `--json`: stdout then holds exactly one JSON object,
`{ "ok": true, "command": "...", "data": {...} }` or
`{ "ok": false, "command": "...", "error": { "code", "exitCode", "message" } }`,
and everything written for a person goes to stderr.

Exit codes mean the same thing for every command: `0` success, `1` an
unexpected error, `2` a mistake you can fix (bad arguments or settings), `3`
not inside a Kixx project or an unsupported project version, `4` a command
that is not available in this version, `10` a content check that found
problems, `11` to `14` the refusals of `kixx-dev new` (a directory that
isn't empty, git not ready, a failed install, a failed push), and `15` to
`21` the refusals of a publish or a rollback (a working tree with changes, a
commit that isn't pushed or doesn't contain the live one, code that differs
from the build's, and a build with no code or no Release recorded), `22`
a secret change, a key rotation, or a deploy refused because the Worker isn't serving its
newest version, `23` a Worker whose modules can't be bundled, and `24` a
deploy that put the code live without its content.
`kixx-dev --help --json` returns the table, and
[commands.md][commands-doc] documents it.

Run a command anywhere inside your project. A Kixx project is the nearest
directory, at or above where you are, that holds `kixx/plugin.json`. You can
also pass a directory as the last argument: `kixx-dev dev ../my-app`.
Outside a project the command exits `3`.

`kixx-dev` loads the framework's own logic from your project's `kixx/`
directory, so one `kixx-dev` works with every Kixx 7 project. It refuses a
project of another major version, and tells you which `kixx-dev` to install.
If your project is newer than your `kixx-dev`, the command still runs and one
line on stderr suggests upgrading.

Commands
--------

- `kixx-dev new <dir>` — create a project: the skeleton, vendored core, the
  2027 Theme, the generated files, and `kixx.lock.json`, committed on `main`,
  with its dev dependencies installed (`npm install` on Node.js,
  `deno install` on Deno). It pushes to `--repository` when given one.
- `kixx-dev add <plugin>` — install a plugin, and every plugin it depends
  on, from this `kixx-dev` into the project: its files in `plugins/`, the
  generated files, its Cloudflare resource names in every environment of
  `cloudflare-config.jsonc`, and `kixx.lock.json`. It checks everything
  before its first write, and is safe to run again.
- `kixx-dev remove <plugin>` — take a plugin out of the project's code: its
  directory in `plugins/`, the generated files, and `kixx.lock.json`. It
  refuses while another plugin depends on it, and while its files differ
  from the lockfile unless `--force` is given. It leaves the plugin's
  config sections, stored data, Cloudflare resources, and secrets as they
  are, and lists them.
- `kixx-dev generate` — rewrite the generated registries, routes, and
  `example.env.secrets` after you change a manifest (`kixx/plugin.json`, a
  plugin's `plugin.json`, or `app/app.json`). Commit what it writes.
- `kixx-dev dev` — run the app locally. It restarts after a change to code,
  and shows a change to content without one.
- `kixx-dev local create` — create a throwaway local instance.
- `kixx-dev local start` — run an instance under the devserver.
- `kixx-dev local list` — list instances.
- `kixx-dev local destroy` — delete a stopped instance.
- `kixx-dev check` — check the project's content, and list every problem and
  every page. It exits `10` when there is a problem.
- `kixx-dev routes` — list the project's routes, without starting the app.
- `kixx-dev render <path>` — print the HTML the working tree renders for one
  page.
- `kixx-dev env create <name>` — set up an environment in the project's
  files: its git branch and site origin, its config sections, and its `.env`
  file. It runs no git command.
- `kixx-dev env list` — list the project's environments, each with the git
  branch it deploys and its site origin.
- `kixx-dev deploy-key generate` — make a new deploy key and its hash. The
  key is shown once and saved nowhere.
- `kixx-dev deploy-key rotate -e <env>` — replace an environment's deploy
  key on Cloudflare: save a new key in `.kixx/secrets.json` and set its hash
  on the Worker. The key is never printed.
- `kixx-dev cloudflare provision -e <env>` — create or verify everything an
  environment needs on Cloudflare: its Worker, its KV namespaces, D1
  databases, and R2 buckets, the deploy key hash and the required secrets, workers.dev, and the custom domain. It
  checks everything before its first change, and is safe to run again.
- `kixx-dev secrets set -e <env> NAME` — add or replace one of the app's
  declared secrets on the environment's Worker. `kixx-dev secrets rotate`
  replaces one that is set. The value comes from stdin, a masked prompt, or
  `--dotenv <file>`, never from the command line.
- `kixx-dev publish -e <env>` — publish the content of the checked-out
  commit to an environment's running site. With `--build-id <id>` it stages
  the content for a build instead, which goes live when the server starts
  with that `BUILD_ID`. It refuses a commit that isn't clean, pushed, and
  up to date with what the site is serving.
- `kixx-dev deploy -e <env>` — deploy the checked-out commit to an
  environment on Cloudflare: its code and its content together. When the
  code has not changed it publishes the content only and uploads nothing.
  Otherwise it stages the content for a new build, then uploads the code,
  so pages never answer `503` in between.
- `kixx-dev release list -e <env>` — show what has been published to an
  environment and what its site is serving.
- `kixx-dev release assign <release-id> -e <env>` — emergency rollback:
  point the running site back at a Release it served before. It changes
  nothing in git.
- `kixx-dev media upload -e <env> --file <path>` — upload images to an
  environment's site and print the `/media/` path of each one. Repeat
  `--file` for each file.
- `kixx-dev admin migrations -e <env>` — list the migrations the
  environment's app and its plugins declare, with each one's status. With
  `--run <id>` it runs one batch of one, with `--dry-run` to preview it or
  `--force` to restart it, using the deploy key.
- `kixx-dev admin jobs -e <env>` — list the environment's background jobs,
  newest first, with `--status` and `--name` to filter them, using the deploy
  key. `--show <id>` prints one job, `--retry <id>` queues a failed one again,
  and `--schedules` lists the recurring schedules.

`kixx-dev --help` also lists the commands that are not available in this
version, under their own heading. Each has `--help`, and running one exits
`4`:

- `upgrade`
- `agents sync`
- `local seed`, `local publish`
- `admin invite`, `admin reset`

The Kixx 6 command names (`kixx dev start`, the `app` commands, the
`cloudflare` worker commands, and the old `admin` commands) are gone, with no
alias.

Documentation:

- [new.md][new-doc]: creating a project.
- [add.md][add-doc]: installing a plugin.
- [remove.md][remove-doc]: removing a plugin.
- [commands.md][commands-doc]: every command and whether it is available,
  `generate`, `--help`, `--json` and its output, and the exit codes.
- [configuration.md][configuration-doc]: how a project is found, supported
  project versions, the `.kixx` settings and which of them go in git, and the
  project files the CLI reads.
- [dev.md][dev-doc]: the local devserver.
- [local.md][local-doc]: throwaway local instances.
- [check.md][check-doc]: the content check.
- [routes.md][routes-doc]: the route table.
- [render.md][render-doc]: rendering one page.
- [env.md][env-doc]: environments, their settings, `env create`, and
  `env list`.
- [deploy-key.md][deploy-key-doc]: the deploy key and its hash, where
  each goes, and replacing the key.
- [publish.md][publish-doc]: publishing content, pre-staging a build, and
  what to do when a publish is refused.
- [deploy.md][deploy-doc]: deploying to Cloudflare, and what to do when a
  deploy is refused.
- [release.md][release-doc]: the release history, and the emergency
  rollback.
- [admin.md][admin-doc]: listing and running migrations, and looking at and
  retrying background jobs, with the deploy key.

<!-- Absolute links so they resolve on npmjs.com and jsr.io. -->
[new-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/new.md
[add-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/add.md
[remove-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/remove.md
[commands-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/commands.md
[configuration-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/configuration.md
[dev-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/dev.md
[local-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/local.md
[check-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/check.md
[routes-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/routes.md
[render-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/render.md
[env-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/env.md
[deploy-key-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/deploy-key.md
[publish-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/publish.md
[deploy-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/deploy.md
[release-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/release.md
[admin-doc]: https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/admin.md

Development
-----------

Install dev dependencies once with `npm install` at the repo root; the devkit's
runners use them. From the repo root:

```
node devkit/run-tests.js                     # full suite on Node.js
deno run -A devkit/run-tests.js              # full suite on Deno
node devkit/run-tests.js devkit/test/lib     # a subtree
node devkit/run-linter.js devkit             # lint
node devkit/kixx-dev.js <command>            # run the CLI from source
```

The runners accept paths relative to the current directory. `run-tests.js`
also takes `--skip <path>` (repeatable). See
[commands/README.md][commands-readme] for adding a command and
[test/README.md][test-readme] for writing tests.

### The project skeleton

`templates/project/` holds the hand-written code and config of a new Kixx
project with no plugins: the app, its entry points and configs for each
target, its README, and its own test and lint setup. It is data: a package
carries it in its payload. The project writer (`lib/scaffold/write-project.js`, which
`kixx-dev new` calls) copies it into a new project, copies core in
beside it as `kixx/`, lays in the theme's content, writes
`.kixx/config.json`, generates the registries, and writes `kixx.lock.json`. See
[docs/scaffold-and-lockfile.md](docs/scaffold-and-lockfile.md).

- Its files import core as `./kixx/...`, which exists only once a project is
  built. Nothing in the devkit imports, runs, or lints them.
- It holds no core, no generated file, and no content: no `pages/`,
  `templates/`, `static-assets/`, or `public/`. A project's content comes
  from a theme, today the 2027 Theme in the repository's `themes/2027/`.
- Its `eslint.config.js` lints server code (`app/`, `test/`, and the
  top-level scripts) and browser code (`pages/`, `static-assets/`,
  `templates/`) with separate globals, and skips `public/`.
- `gitignore` is written into the project as `.gitignore`. It is the only
  file that is renamed. It ignores everything in `.kixx/` except
  `config.json`, with the same lines `kixx-dev env create` adds to an older
  project.
- It can't hold a file whose name starts with a dot: the payload reader
  skips those. The writer makes `.env.development.secrets` and
  `.kixx/config.json` itself.
- Four files carry the project name, and the writer replaces each token,
  which must occur exactly once: `# kixx-app` in `README.md`,
  `"name": "kixx-app"` in `node-config.jsonc` and `cloudflare-config.jsonc`,
  `name: 'kixx-app'` in `virtual-hosts.js`, and in
  `cloudflare-config.jsonc` the `replace-with-worker-name`,
  `replace-with-key-value-namespace-name`, and
  `replace-with-content-namespace-name` placeholders. The
  `replace-with-...-id` placeholders stay until `kixx-dev cloudflare
  provision` fills them. Change a token and the writer must change with it.
- The repository's import hygiene test (`test/kixx/import-hygiene.test.js`)
  checks its imports.

### The payload

`kixx-dev` carries the source of the Kixx version it belongs to: core,
first-party plugins, starter themes, and the skeleton (CLI-4). `new` copies
from it. From a checkout of this repository it reads them from the
repository itself. A package carries them in `payload/`, which
`node tools/stage-devkit-payload.js` stages before a pack or publish; it is
git-ignored and never committed. Every staged file's name ends with
`.payload`, so JSR publishes its bytes unchanged. See "The Payload" in
[docs/packaging-and-runtimes.md](docs/packaging-and-runtimes.md).

[commands-readme]: https://github.com/kixx-framework/kixx/blob/main/devkit/commands/README.md
[test-readme]: https://github.com/kixx-framework/kixx/blob/main/devkit/test/README.md

Copyright and License
---------------------
Copyright: (c) 2017 - 2026 by Kris Walker (www.kriswalker.me)

Unless otherwise indicated, all source code is licensed under the MIT license. See LICENSE for details.
