# `kixx-dev add` — Install a Plugin

```sh
kixx-dev add <plugin> [directory]
```

Installs a plugin into your project, with every plugin it depends on. The
plugins come from the `kixx-dev` you run, which carries each first-party
plugin at its own version. It takes no options of its own. The project is
found from `directory`, or from the working directory when you pass none;
see [configuration.md](configuration.md#how-a-project-is-found).

It only writes files in your project. It runs no git command, contacts no
site and no Cloudflare account, sets no secret, and runs no migration. When
it is done it tells you what is left to do, as commands for you to run.

```
$ kixx-dev add doc-store
Installed the doc-store plugin for Kixx 7.0.0-alpha.2.

  installed  plugins/doc-store  (version 7.0.0-alpha.2, 41 files)
  updated    cloudflare-config.jsonc
  updated    node-registry.generated.js
  updated    cloudflare-registry.generated.js
  unchanged  cloudflare-durable-objects.generated.js
  updated    routes.generated.js
  unchanged  example.env.secrets
  updated    kixx.lock.json

Added to cloudflare-config.jsonc:
  environments.production.DOCUMENT_STORE.databaseName: "my-site-document-store"

Next:

Create the Cloudflare resources the doc-store plugin declares, in each
environment:
    kixx-dev cloudflare provision -e production

Commit the changes:
    git add plugins/doc-store cloudflare-config.jsonc node-registry.generated.js cloudflare-registry.generated.js routes.generated.js kixx.lock.json
    git commit -m "Add the doc-store plugin"

Note: Committing these changes gives the project a new code fingerprint. An
environment that is already running then refuses content-only publishes from the
new commit until its code is deployed again. On Cloudflare, "kixx-dev deploy -e
<environment>" does that. On a Node.js or Deno host, that means pre-staging the
content under a new build id and restarting the server with it.
```

## What it does, in order

It checks everything first, and writes nothing until every check has
passed:

1. **Reads `kixx.lock.json`**, which records what your project has
   installed.
2. **Compares versions.** Your `kixx-dev` and your project's Kixx (the
   `version` in `kixx/plugin.json`) must be the same version. See
   [The version rule](#the-version-rule).
3. **Finds the plugin**, and every plugin it depends on, in what this
   `kixx-dev` carries.
4. **Asks your project's own Kixx** whether the installation is valid with
   the plugins added, and what the generated files will hold. Your project's
   Kixx reads the new manifests before a single file is copied.

Then it writes, in this order:

1. **The plugins**, each to `plugins/<name>/`, dependencies first. Every
   file is copied byte for byte.
2. **The generated files**: the registries, the routes, and
   `example.env.secrets`, as [`kixx-dev generate`](commands.md#generate)
   writes them. They wire the plugin into your app. Your entry points
   import them, so nothing else is edited.
3. **`cloudflare-config.jsonc`**, when your project has that file. Each
   environment gets the name of every KV namespace, D1 database, and R2
   bucket the plugins declare. See [Cloudflare resource names](#cloudflare-resource-names).
4. **`kixx.lock.json`**, last: each plugin's version, and a digest of each
   of its files.

A plugin's pages, templates, and static assets stay in `plugins/<name>/`.
Nothing is copied into your own `pages/`, `templates/`, or `static-assets/`.

## What is left to do

`add` lists these as next steps, and only the ones that apply:

- **Replace a placeholder name** in `cloudflare-config.jsonc`, when it
  wrote one. See [Cloudflare resource names](#cloudflare-resource-names).
- **Create the Cloudflare resources**: one
  [`kixx-dev cloudflare provision -e <environment>`](cloudflare.md) for each
  environment in `cloudflare-config.jsonc`, when a plugin declares a KV
  namespace, a D1 database, or an R2 bucket.
- **Set the plugins' secrets**, required ones first. On Cloudflare, use
  [`kixx-dev secrets set`](secrets.md). On a Node.js or Deno host, a secret
  goes in the environment's `.env.<environment>.secrets` file. `add` prints
  the names. It never asks for a value.
- **Commit the changes.** The plugin's files are part of your project, and
  so are the generated files and the lockfile.
- **Run the plugins' migrations** in each environment, after its code is
  deployed, with [`kixx-dev admin migrations`](admin.md).

A plugin's Durable Object classes need nothing from you: Cloudflare creates
a class the first time an environment is deployed with it. `add` says so in
a note.

The last note is about the code fingerprint. The commit changes your
project's code, so a running environment refuses content-only publishes
from it until its code is deployed again. See
[env.md](env.md#the-note-about-the-code-fingerprint).

## Dependencies

A plugin names the plugins it depends on in its `plugin.json`. `add`
installs each one that your project lacks, before the plugin that needs it,
and reports every plugin on its own line.

- A dependency your project already has is left as it is, and reported
  `unchanged`.
- A dependency may be a plugin of your own, one that `kixx-dev` doesn't
  carry. It only has to be installed in your project.
- A dependency that is neither in your project nor in this `kixx-dev` stops
  the command.

## Cloudflare resource names

A plugin can declare KV namespaces, D1 databases, and R2 buckets. The
doc-store plugin declares a D1 database, at the config section `DOCUMENT_STORE`. Each
environment has its own, so `add` writes a name into every environment that
`cloudflare-config.jsonc` has:

```jsonc
"production": {
    "WORKER": { "name": "my-site" },
    // ... the two KV namespaces ...
    "DOCUMENT_STORE": {
        "databaseName": "my-site-document-store"
    }
}
```

- The name is the environment's Worker name, then the config section in
  lowercase with hyphens. You may change it before you provision.
- An R2 bucket's name ends with the bucket's own name in the plugin's
  config: a bucket named `files` is `my-site-files`. A plugin may mark a
  bucket as shared, which makes it one bucket for every environment. Its
  name starts with your app's name, the top-level `name` of the file, so it
  is the same in every environment. When another environment already records
  a name for it, `add` uses that one. When they record different names, `add`
  stops, lists them, and writes nothing: give them all the same name first.
- Only the name is written. The binding name comes from the plugin's own
  default, and [`kixx-dev cloudflare provision`](cloudflare.md) adds the id
  when it finds or creates the resource. An R2 bucket has no id.
- To add a bucket of your own to a plugin that has a map of buckets, add its
  block to the map in each environment that needs it, with a `bindingName`.
  Then give it a `bucketName`, or run `kixx-dev add` for that plugin again
  to have it named by the same rule.
- A name that is already there is never changed.
- An environment whose block names no Worker gets a placeholder, such as
  `replace-with-document-store-name`. So does a shared bucket in a file with
  no top-level `name`. `add` tells you which one to replace.
- The file is edited in place. Your comments and every other character of
  it stay as they are.

An environment you create later gets the names from
[`kixx-dev env create`](env.md#plugins).

## Run it again whenever you like

A plugin is installed when `kixx.lock.json` records it and its directory
holds a `plugin.json`. `add` leaves an installed plugin alone: it reads none
of its files and writes none, so your edits to it are safe. It then does
the rest again:

- it rewrites the generated files, which changes nothing when they are up
  to date;
- it fills in a resource name that an environment in
  `cloudflare-config.jsonc` lacks;
- it lists what is left to do.

```
$ kixx-dev add doc-store
The "doc-store" plugin is already installed. Nothing changed.

Next:

Create the Cloudflare resources the doc-store plugin declares, in each
environment:
    kixx-dev cloudflare provision -e production
```

It can't tell whether you have provisioned or set a secret already, so
those steps are listed every time.

## The version rule

Your `kixx-dev` carries one version of every plugin: its own. Those plugins
were tested with that version of Kixx, so `add` installs them only into a
project whose Kixx is the same version. When the versions differ it stops,
exits `28`, and gives you the command for the `kixx-dev` of your project's
version:

```
$ kixx-dev add doc-store
This kixx-dev is version 7.0.0-alpha.2, and the project's Kixx is version
7.0.0-alpha.1. A plugin is installed by the kixx-dev of the project's own
version, so nothing was written. Run that version, for example:

    npx kixx-dev@7.0.0-alpha.1 add doc-store

```

The project's version is the one in `kixx/plugin.json`.

## When your project's Kixx can't take the plugin

Before it copies anything, `add` has your project's own Kixx check the
installation with the plugin added. When that check fails, `add` exits `29`,
prints each problem on its own line, and writes nothing:

```
$ kixx-dev add doc-store
This project's Kixx (version 7.0.0-alpha.2) can't take the "doc-store" plugin,
so nothing was written. Its own check of the installation with the plugin added
found:

Invalid plugin manifest plugins/doc-store/plugin.json:
  - "cloudflare.d1Databases" is not a manifest key

```

That is a project created with `kixx-dev` 7.0.0-alpha.2 as it was
published: its Kixx is older than the plugin, and doesn't know a key of the
plugin's manifest. Such a project can't take the plugin until its Kixx is
upgraded, and `kixx-dev upgrade` is not available in this version. The same
exit covers a plugin that needs a later Kixx than your project has, and a
conflict between plugins, such as two that provide the same service.

## When it stops

Each of these writes nothing. All but two exit `2`:

- **No `kixx.lock.json`, or one it can't read.** Restore it from git. A
  lockfile written by a newer `kixx-dev` needs that newer `kixx-dev`.
- **Another Kixx version** than this `kixx-dev`: exit `28`. See
  [The version rule](#the-version-rule).
- **A plugin this `kixx-dev` doesn't carry.** The message lists the ones it
  does.
- **A dependency that is nowhere**: neither in your project nor in this
  `kixx-dev`. The message names the plugin and the dependency.
- **A project that is not valid as it is**, such as one with a broken
  `plugin.json`. The message names the file and the problem. Fix it first.
- **A `plugins/<name>/` directory that exists**, for a plugin your project
  doesn't have installed. `add` never writes into a plugin directory that
  exists, whatever it holds: it may be a plugin of your own with the same
  name. Delete the directory, or move it away, and run `add` again.
- **A plugin your project's Kixx rejects**: exit `29`. See
  [above](#when-your-projects-kixx-cant-take-the-plugin).
- **A `cloudflare-config.jsonc` it can't parse or can't edit safely**, such
  as one with a config section that is not an object. It prints each member
  to add, so you can add it yourself and run `add` again.

**If `add` is interrupted** while it writes, by a full disk for example, it
stops with that error and undoes nothing. The lockfile is written last, so
it doesn't record the plugin, and the next `add` stops at the directory the
first one left. Delete `plugins/<name>/`, or discard the changes with git,
and run `add` again.

## A project made for Node.js only

A project with no `cloudflare-config.jsonc` gets the plugin, the generated
files, and the lockfile, and no config change: on Node.js and Deno a
plugin's settings come from its own defaults. `add` lists no Cloudflare
step, and names each secret for the environment's `.env.<environment>.secrets`
file.

## `--json`

`add` never prompts, so it runs the same under `--json`. `data` is:

```json
{
  "plugin": "doc-store",
  "kixxVersion": "7.0.0-alpha.2",
  "plugins": [
    { "name": "doc-store", "version": "7.0.0-alpha.2", "action": "installed", "fileCount": 41 }
  ],
  "files": [
    { "path": "cloudflare-config.jsonc", "action": "updated" },
    { "path": "node-registry.generated.js", "action": "updated" },
    { "path": "cloudflare-registry.generated.js", "action": "updated" },
    { "path": "cloudflare-durable-objects.generated.js", "action": "unchanged" },
    { "path": "routes.generated.js", "action": "updated" },
    { "path": "example.env.secrets", "action": "unchanged" },
    { "path": "kixx.lock.json", "action": "updated" }
  ],
  "config": [
    { "file": "cloudflare-config.jsonc", "environment": "production", "path": "DOCUMENT_STORE.databaseName", "value": "my-site-document-store" }
  ],
  "cloudflare": {
    "kvNamespaces": [],
    "d1Databases": [ { "owner": "doc-store", "config": "DOCUMENT_STORE" } ],
    "r2Buckets": [],
    "durableObjects": []
  },
  "secrets": [],
  "migrations": [],
  "nextSteps": [
    "Create the Cloudflare resources the doc-store plugin declares, in each environment:\n    kixx-dev cloudflare provision -e production",
    "Commit the changes:\n    git add plugins/doc-store cloudflare-config.jsonc node-registry.generated.js cloudflare-registry.generated.js routes.generated.js kixx.lock.json\n    git commit -m \"Add the doc-store plugin\""
  ],
  "warnings": [
    "Committing these changes gives the project a new code fingerprint. An environment that is already running then refuses content-only publishes from the new commit until its code is deployed again. On Cloudflare, \"kixx-dev deploy -e <environment>\" does that. On a Node.js or Deno host, that means pre-staging the content under a new build id and restarting the server with it."
  ]
}
```

- `plugins` holds the plugin and each plugin of this `kixx-dev` that it
  depends on, dependencies first. `action` is `installed` or `unchanged`.
  For an `unchanged` plugin, `version` and `fileCount` are what the lockfile
  records.
- `files` holds `cloudflare-config.jsonc` when your project has it, then
  each generated file, then `kixx.lock.json`. `action` is `created`,
  `updated`, or `unchanged`.
- `config` holds each name it added to a config file.
- `cloudflare`, `secrets`, and `migrations` hold what the plugins in
  `plugins` declare, whether this run installed them or not.
  `durableObjects` entries are `{ owner, className, config }`, `secrets`
  entries are `{ owner, name, required, description }` with `required` one
  of `true`, `false`, or `"outsideDevelopment"`, and `migrations` entries
  are `{ owner, id }`. A secret's value is never in the output.
- A step in `nextSteps` is an instruction that ends with a colon, then one
  or more lines indented four spaces.

Two refusals carry `data` beside the error:

- Exit `28`, `KixxVersionMismatch`:
  `{ "plugin": "doc-store", "kixxDevVersion": "7.0.0-alpha.2", "projectVersion": "7.0.0-alpha.1" }`.
- Exit `29`, `PluginNotInstallable`:
  `{ "plugin", "plugins", "kixxVersion", "problems" }`. `plugins` names each
  plugin the run would have installed, dependencies first. Each of
  `problems` is `{ "message", "source" }`, as your project's Kixx reported
  it: `source` is the manifest key the problem is at, or empty.

  ```json
  {"ok":false,"command":"add","error":{"code":"PluginNotInstallable","exitCode":29,"message":"This project's Kixx (version 7.0.0-alpha.2) can't take the \"doc-store\" plugin, so nothing was written. Its own check of the installation with the plugin added found:\n\nInvalid plugin manifest plugins/doc-store/plugin.json:\n  - \"cloudflare.d1Databases\" is not a manifest key\n"},"data":{"plugin":"doc-store","plugins":["doc-store"],"kixxVersion":"7.0.0-alpha.2","problems":[{"message":"\"cloudflare.d1Databases\" is not a manifest key","source":"cloudflare.d1Databases"}]}}
  ```

## Exit codes

`0` when the plugin is installed, also when it already was. `28` and `29`
as above. `2` for every other refusal, and `3` outside a project. The full
table is in [commands.md](commands.md#exit-codes).
