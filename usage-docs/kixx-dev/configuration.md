# Configuration

How `kixx-dev` finds your project, which project versions it supports, and
where its settings live.

## How a project is found

A Kixx project is a directory that holds `kixx/plugin.json`: the manifest of
the Kixx core your project carries in its `kixx/` directory.

A command that needs a project starts at the directory you pass as its last
argument, or at the working directory when you pass none. It then walks up,
one directory at a time, and uses the first directory that holds
`kixx/plugin.json`. So you can run a command anywhere inside your project:

```sh
cd my-site/pages/blog
kixx-dev generate          # works on my-site
kixx-dev generate ~/my-site
```

When no directory at or above the start holds `kixx/plugin.json`, the
command prints where it looked and exits `3`.

A project needs no `.kixx/` directory to be found.

## Supported project versions

`kixx-dev` reads the `version` in your project's `kixx/plugin.json` before
it does anything else in the project.

- **Kixx 7.0.0 and later 7.x versions are supported.** A prerelease tag is
  ignored, so `7.0.0-alpha.0` counts as `7.0.0`.
- **Another major version is refused.** The command exits `3` and tells you
  which `kixx-dev` to install, or to upgrade the project's Kixx.
- **A project newer than your `kixx-dev`, in the same major version, still
  runs.** One line on stderr tells you so. Upgrade `kixx-dev` if something
  fails. Here the prerelease tag counts: `7.0.0` is newer than
  `7.0.0-alpha.0`.
- A `kixx/plugin.json` that is not JSON, or has no version, also exits `3`.

## Your project's own Kixx does the work

`kixx-dev` holds no copy of the framework's logic. When a command needs it,
`kixx-dev` loads it from your project's `kixx/` directory:

- `kixx-dev generate` runs your project's generator.
- `kixx-dev check` runs your project's content compiler.
- `kixx-dev routes` describes your route table with your project's router
  rules.
- `kixx-dev render` boots your app with your project's own boot code.
- `kixx-dev dev` and `kixx-dev local start` ask your project's Kixx which
  files are code, to decide when to restart your app.
- `kixx-dev local create` reads `example.env.secrets` with your project's
  parser.
- `kixx-dev env create` reads `node-config.jsonc` and
  `cloudflare-config.jsonc` with your project's parser, before and after it
  adds an environment to them.
- `kixx-dev deploy-key generate` makes the key with your project's deploy
  key code, so it is a key your site accepts.
- `kixx-dev publish` compiles your content with your project's compiler,
  works out the fingerprint of your commit's code with your project's Kixx,
  and checks a `--build-id` with the rule your server checks its own
  `BUILD_ID` with.
- `kixx-dev publish`, `kixx-dev release list`, and `kixx-dev release assign`
  ask your project's Kixx which version of the content format it writes,
  and send nothing to a site that runs another.

That is why one `kixx-dev` works with every supported project version, and
why what it writes is what your project's Kixx expects.

Two commands load your app's code into `kixx-dev`'s own process:
[`routes`](routes.md) imports your `virtual-hosts.js` and the routes modules
it names, and [`render`](render.md) imports your registry, your `app/app.js`,
and your plugins' lifecycle modules. No other command does, and no command
imports an entry point. `kixx-dev dev` and `kixx-dev local start` run your
app's `node-server.js` in a separate process; see [dev.md](dev.md#runtimes).

If a file `kixx-dev` needs is missing from your project's `kixx/`, the
command exits `3` and names the file. Restore the `kixx/` directory.

## Settings: the two `.kixx` layers

Settings live in a `.kixx` directory in two places: your home directory and
your project's directory.

```
~/.kixx/config.json             <- home layer, settings
~/.kixx/secrets.json            <- home layer, secrets
<project>/.kixx/config.json     <- project layer, settings
<project>/.kixx/secrets.json    <- project layer, secrets
```

The project layer is merged over the home layer. Write a shared value once
in `~/.kixx`, and put only what differs in each project. A `null` in the
project layer cancels the value from the home layer.

- A missing directory or file is an empty layer.
- A file that exists but is not a JSON object is a usage error (exit `2`)
  that names the file.
- Secret values go in `secrets.json`, never in `config.json` or any other
  file git tracks.

The files are loaded and checked for every command that needs a project, so
a broken file is reported early.

### What goes in git

**Commit your project's `.kixx/config.json`, and nothing else in `.kixx/`.**
It records your environments, which your teammates and your CI jobs need.
Everything else in the directory is a secret, or data `kixx-dev` writes for
your machine alone. These two lines in your project's `.gitignore` do it:

```
.kixx/*
!.kixx/config.json
```

The first ignores everything in `.kixx/`. The second takes `config.json`
back out. A project made with `kixx-dev new` has both lines, and a
committed `.kixx/config.json` that maps `production` to `main`. In an older
project, [`kixx-dev env create`](env.md#kixx-dev-env-create) adds the lines
when they are missing.

### The settings

| Key | File | What it is |
| --- | --- | --- |
| `app.environments.<env>.branch` | `config.json` | The git branch the environment deploys. `production` deploys `main` when none is recorded. |
| `app.environments.<env>.origin` | `config.json` | The environment's site origin, such as `https://www.example.com`. |
| `app.environments.<env>.deployKey` | `secrets.json` | The environment's deploy key. The `KIXX_DEPLOY_KEY` environment variable is read first, so CI needs no file. [`kixx-dev cloudflare provision`](cloudflare.md) saves a new one here when there is none. |
| `cloudflare.apiToken` | `secrets.json` | The Cloudflare API token for [`kixx-dev cloudflare provision`](cloudflare.md) and [`kixx-dev secrets`](secrets.md). The `CLOUDFLARE_API_TOKEN` environment variable is read first. |

`<env>` is an environment's name, such as `production`. See
[env.md](env.md) for what an environment is, the rules for each value,
[`kixx-dev env create`](env.md#kixx-dev-env-create), which records the
branch and the site origin, and
[`kixx-dev env list`](env.md#kixx-dev-env-list), which shows them.
[`kixx-dev publish`](publish.md) reads all three. The Cloudflare account id
is not a secret and is not a setting: it is `accountId` in
`cloudflare-config.jsonc` (see [cloudflare.md](cloudflare.md#credentials)).

`.kixx/` also holds data that `kixx-dev` writes. Local instances live in
`<project>/.kixx/instances/` by default; see [local.md](local.md).

## Project files `kixx-dev` reads

| File | Read by | Notes |
| --- | --- | --- |
| `kixx/plugin.json` | every command that needs a project | Finds the project and gives its version. |
| `.kixx/config.json`, `.kixx/secrets.json` | every command that needs a project | Your settings, merged over the same two files in `~/.kixx/`; see [above](#settings-the-two-kixx-layers). `env list`, `publish`, and the `release` commands read your environments from them. |
| `kixx/plugin.json`, each `plugins/<name>/plugin.json`, `app/app.json` | `generate`, `add`, `remove`, `check`, `dev`, `local start`, `publish` | The manifests. Read by your project's own Kixx: to generate, to find your plugins' content, to tell content from code, and to check an installation before a plugin is added or removed. |
| `kixx.lock.json` | `add`, `remove` | What your project has installed, with a digest of every vendored file. `add` records each plugin it installs. `remove` compares a plugin's files with it, then takes the plugin out of it. See [add.md](add.md) and [remove.md](remove.md). |
| `plugins/<name>/`, the generated files | `add`, `remove` | `add` writes a plugin's directory and `remove` deletes it. Both rewrite the generated files, as `generate` does. |
| `cloudflare-config.jsonc`, `node-config.jsonc` | `add`, `remove` | `add` adds the names of a plugin's KV namespaces and D1 databases to each environment of `cloudflare-config.jsonc`. `remove` reads both files to list the config sections a plugin leaves, and edits neither. |
| `pages/`, `templates/`, `static-assets/`, `public/`, and your plugins' content directories | `check`, `render`, `publish` | Your content, as it is on disk. `publish` refuses to run unless the files on disk are the commit's. |
| `virtual-hosts.js` | `routes` | Imported, with the routes modules it names. |
| `node-registry.generated.js`, `app/app.js`, `node-config.jsonc`, and your dotenv files | `render` | What your app boots from. `render` boots it without listening. |
| `example.env.secrets` | `local create` | Generated by `generate`. Lists the secret names your app needs. |
| `example.env` | `local create` | The starting point of an instance's `.env`. |
| `node-server.js` | `dev`, `local create`, `local start` | The entry point `kixx-dev` runs your app through. |
| `.kixx/config.json`, `node-config.jsonc`, `cloudflare-config.jsonc`, `.gitignore` | `env create` | Read, and added to when the environment is missing from one. Of the settings, it uses your project's `.kixx/config.json` alone, never the one in `~/.kixx/`. See [env.md](env.md#kixx-dev-env-create). |
| `cloudflare-config.jsonc`, `example.env.secrets`, `.env.<env>.secrets`, `.kixx/config.json`, `.gitignore` | `cloudflare provision` | Reads the environment's block, the secret names, and the values of the required secrets the Worker lacks; `.env.<env>.secrets` is git-ignored and optional. Writes the namespace ids and `accountId` into `cloudflare-config.jsonc`, the workers.dev site origin into your project's `.kixx/config.json`, and a new deploy key into your project's `.kixx/secrets.json`. See [cloudflare.md](cloudflare.md). |
| `cloudflare-config.jsonc`, `example.env.secrets`, and the `--dotenv` file | `secrets set`, `secrets rotate` | The environment's block and the declared secret names; the value of the one secret, from the `--dotenv` file when you name one. See [secrets.md](secrets.md). |
| `example.env`, `.env.<env>` | `env create` | `.env.<env>` is created as a copy of `example.env` when the environment has none. |
| Your git repository | `publish` | Read with your local `git`: the commit that is checked out, whether the working tree is clean, the commit's files, and the environment's branch on the git remote `origin`. `publish` may fetch from `origin`. It never changes your files, your index, or a local branch. See [publish.md](publish.md#what-you-need). |

`example.env.secrets` holds names, never values. A plain `NAME=` line is a
required secret. A line after `# @optional` is optional. A line after
`# @required-outside-development` is required in every environment except
`development`. It is generated, so change a manifest and run
`kixx-dev generate`; don't edit it.

`kixx-dev` never prints a secret value. An error about a secrets file names
the file, never a line's text.
