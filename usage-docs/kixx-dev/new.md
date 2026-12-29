# `kixx-dev new`

Creates a Kixx project in a new or empty directory, commits it, installs its
dev dependencies, and pushes it when you give it a repository.

```sh
kixx-dev new [options] <dir>
```

```
$ kixx-dev new my-site
Targets:
  1. both - Cloudflare and Node.js (Node.js also runs on Deno)
  2. cloudflare - Cloudflare
  3. node - Node.js only, without the Cloudflare entry point and config
Targets [both]:
GitHub repository URL (optional):
Wrote 263 files to /home/you/my-site, and committed them on main.
...
Next:
  cd my-site
  kixx-dev dev
```

Then `kixx-dev dev` serves the theme's home page at `http://localhost:2026`,
and `node run-tests.js`, `deno run -A run-tests.js`, and `node run-linter.js`
pass.

`new` runs anywhere. It needs no Kixx project, and it takes no trailing
directory argument: `<dir>` is where the project goes.

## Without installing kixx-dev

You can run `new` once without installing `kixx-dev`. While Kixx 7 is in
prerelease:

```sh
npm create kixx@alpha my-site
deno run -A jsr:@kixx/dev@^7.0.0-alpha new my-site
```

`npm create kixx` runs the `create-kixx` package, which runs `kixx-dev new`
with the same arguments, from the `kixx-dev` of its own version: the same
prompts, options, `--json` output, and exit codes. npm keeps options for
itself unless they follow `--`:

```sh
npm create kixx@alpha my-site -- --yes --targets node
```

`deno run -A` grants the one run every permission. The installed command
needs fewer; the [devkit README](../../devkit/README.md) lists them. Deno
caches JSR's package metadata, so add `--reload` to pick up a newer
prerelease.

The "Next" step, `kixx-dev dev`, needs the installed command. On success,
`create-kixx` ends with the command that installs the version it ran (not
with `--json`, `--help`, or `--version`):

```
$ npm create kixx@alpha my-site -- --yes
...
Next:
  cd my-site
  kixx-dev dev

To run kixx-dev dev, install the kixx-dev command:
  npm install -g kixx-dev@7.0.0-alpha.1
```

`npm install -g kixx-dev@alpha`, or the Deno install in the devkit README,
works too.

## Before you start

`new` needs `git` 2.28 or later, with a commit identity. It checks both
before it writes anything, and exits `12` (`GitNotReady`) when either is
missing. To set an identity:

```sh
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

`<dir>` must not exist, or must be empty. Otherwise `new` exits `11`
(`DirectoryNotEmpty`) and writes nothing.

## The project name

The project's name comes from the directory's name: lowercased, with each run
of other characters turned into one dash, and dashes trimmed from the ends.
`my-site` and `My Site!` both give `my-site`. The name must start with a
letter and have at most 63 lowercase letters, digits, and dashes, because it
is also the Cloudflare Worker's name. A directory like `2027` is refused
(exit `2`): choose another directory name. There is no `--name` flag.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `--preset <name>` | `core` | What to scaffold. A preset is a list of plugins to install with the project. Only `core` in this version, which installs none: add plugins afterwards with [`kixx-dev add`](add.md). `website-studio` and `application` come in later versions. |
| `--theme <name>` | `2027` | The starter theme. Only the 2027 Theme in this version. |
| `--targets <both\|cloudflare\|node>` | `both` | Where you will deploy. See [Targets](#targets). |
| `--repository <url>` | none | A git remote URL. `new` sets it as `origin` and pushes `main` to it. |
| `-y`, `--yes` | | Take the defaults for everything you didn't pass. |
| `--no-install` | | Don't install the dev dependencies. |

Any other `--preset`, `--theme`, or `--targets` value is refused (exit `2`)
with a message naming the values allowed.

## Prompts

In a terminal, `new` asks for the targets and the repository, unless you
passed `--targets` or `--repository`. Press Enter to take the default
(`both`, and no repository). An answer that isn't a choice is refused: run the
command again. It never asks for the preset or the theme while each has only
one value.

It never asks when you pass `--yes` or `--json`, or when stdin isn't a
terminal (in a script or CI). It takes the defaults and prints one line naming
what it chose:

```
Creating my-site with preset core, theme 2027, targets both, and no repository.
```

## Targets

Every project gets the Node.js entry point and config (`node-server.js`,
`node-config.jsonc`), because `kixx-dev dev`, `check`, `routes`, and `render`
run your app on Node.js or Deno. The targets choose only what you deploy to:

- `both` and `cloudflare` also write `cloudflare-server.js` and
  `cloudflare-config.jsonc`. They write the same files; the choice is recorded
  for later commands.
- `node` leaves those two files out. Everything else is the same, including
  the generated Cloudflare registries.

## What it writes

- The app skeleton: `app/`, `virtual-hosts.js`, the entry points and configs
  for your targets, `example.env`, `package.json`, `.gitignore`, the test and
  lint setup (`run-tests.js`, `run-linter.js`, `eslint.config.js`, `test/`),
  and a `README.md` covering how to run, test, check, and publish the
  project. Your project's name replaces `kixx-app` in the configs, the
  virtual host, and the README.
- Kixx core, vendored at `kixx/`.
- The 2027 Theme's `pages/`, `templates/`, `static-assets/`, and `public/`.
  They are yours to change.
- The five generated files (`node-registry.generated.js`,
  `cloudflare-registry.generated.js`, `cloudflare-durable-objects.generated.js`,
  `routes.generated.js`, and `example.env.secrets`), written by your project's
  own `kixx/` as `kixx-dev generate` writes them.
- `kixx.lock.json`: the Kixx version and a SHA-256 of every vendored file.
  [`kixx-dev add`](add.md) records each plugin it installs there,
  [`kixx-dev remove`](remove.md) compares a plugin's files with it, and
  `kixx-dev upgrade` will use it. See the
  [lockfile schema](../../devkit/docs/scaffold-and-lockfile.md#the-lockfile).
- An empty `.env.development.secrets` for your development secrets. It is
  git-ignored. No secret is written to a tracked file.
- `.kixx/config.json`, which records that your `production` environment
  deploys the `main` branch. It is committed, so your teammates and your CI
  jobs have it. `.gitignore` ignores everything else in `.kixx/`: secrets
  (`.kixx/secrets.json`), local instances, and state files. See
  [env.md](env.md) for environments, and
  [configuration.md](configuration.md#what-goes-in-git) for what goes in
  git.

## Git

`new` creates the repository with `main` as its branch and commits every file
with the message `Create a Kixx project with kixx-dev new`. If writing or
committing fails, it removes what it wrote (the directory and any parent
directories too, if it made them) and exits.

With `--repository`, after the install it runs `git remote add origin <url>`
and `git push -u origin main`. When `new` doesn't ask (see above), neither
does the push: git won't ask for credentials and ssh won't ask for a
passphrase or to trust a host, so a push that needs them fails. A URL's
password, and the user name of an `http(s)` URL (often a token), never appear
in `new`'s output or `--json` data: they show as `***`. If the push fails, the
project, its commit, and the remote stay. `new` exits `14` (`PushFailed`) and
says how to push by hand.

## Install

Without `--no-install`, `new` installs the project's dev dependencies
(kixx-test, kixx-assert, and kixx-linting) with the runtime `kixx-dev` runs
on:

- Node.js: `npm install`.
- Deno: `deno install`. It writes `node_modules/`, which `node` also uses, and
  a `deno.lock`, which is git-ignored like `package-lock.json`.

If the install fails, the project and its commit stay. `new` exits `13`
(`InstallFailed`), names the command to run in the project, and, when you gave
a repository, the push still to do.

## `--json`

`data` on success:

```json
{
    "directory": "/home/you/my-site",
    "name": "my-site",
    "preset": "core",
    "theme": "2027",
    "targets": "both",
    "kixxVersion": "7.0.0-alpha.0",
    "files": [ ".env.development.secrets", ".gitignore", ".kixx/config.json", "README.md", "..." ],
    "lockfile": "kixx.lock.json",
    "git": { "branch": "main", "commit": "<sha>", "remote": "git@github.com:you/my-site.git", "pushed": true },
    "install": { "ran": true, "command": "npm install" }
}
```

- `files` lists, sorted, every file `new` wrote.
- `git.remote` is `null` without a repository, and has its credentials
  replaced by `***` as above. `git.pushed` is `true` only when the push finished.
- `install.ran` is `true` only when the install finished. `install.command`
  is what ran, or what to run (`npm install` or `deno install`).

An exit `13` or `14` carries the same `data` beside `error`, so a script sees
what exists.

## Exit codes

| Code | Name | When |
| --- | --- | --- |
| `0` | `Success` | The project is written, committed, installed (unless `--no-install`), and pushed (when given a repository). |
| `2` | `UsageError` | A refused name, preset, theme, targets value, or empty `--repository`; or `GitFailed`, when `git init` or the commit failed and the project was removed. |
| `11` | `DirectoryNotEmpty` | `<dir>` holds files. Nothing was written. |
| `12` | `GitNotReady` | git is missing, or has no commit identity. Nothing was written. |
| `13` | `InstallFailed` | Written and committed; the install failed. |
| `14` | `PushFailed` | Written, committed, and installed; adding the remote or the push failed. |

See [commands.md](commands.md#exit-codes) for the full table.
