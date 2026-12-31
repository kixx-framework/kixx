# `kixx-dev remove` — Remove a Plugin

```sh
kixx-dev remove [--force] <plugin> [directory]
```

Takes a plugin out of your project's code: it deletes `plugins/<plugin>/`,
rewrites the generated files without the plugin, and takes the plugin out
of `kixx.lock.json`. The project is found from `directory`, or from the
working directory when you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

It only removes the plugin's code. It leaves the plugin's config sections,
the data it stored, its Cloudflare resources, and its secrets as they are,
and lists them for you. It runs no git command, and contacts no site and no
Cloudflare account.

```
$ kixx-dev remove doc-store
Removed the doc-store plugin (version 7.0.0-alpha.2).

  removed    plugins/doc-store  (41 files)
  updated    node-registry.generated.js
  updated    cloudflare-registry.generated.js
  unchanged  cloudflare-durable-objects.generated.js
  updated    routes.generated.js
  unchanged  example.env.secrets
  updated    kixx.lock.json

Left in cloudflare-config.jsonc, where nothing reads it now:
  environments.production.DOCUMENT_STORE

Its Cloudflare resources, which this command never deletes:
  production: D1 database my-site-document-store (no id recorded)

Its default settings on Node.js and Deno were:
  DOCUMENT_STORE: {"path":"data/document-store.sqlite"}

Next:

Commit the changes:
    git rm -r -q --cached --ignore-unmatch plugins/doc-store
    git add node-registry.generated.js cloudflare-registry.generated.js routes.generated.js kixx.lock.json
    git commit -m "Remove the doc-store plugin"

Note: Only the plugin's code was removed. What it stored is untouched: its files
under the app's data directory on Node.js and Deno, and its Cloudflare
resources. Delete them yourself when you no longer need the data.

Note: App code that imports from plugins/doc-store/, and a migration in
app/app.json that uses it, fails until you change it.

Note: Committing these changes gives the project a new code fingerprint. An
environment that is already running then refuses content-only publishes from the
new commit until its code is deployed again. On Cloudflare, "kixx-dev deploy -e
<environment>" does that. On a Node.js or Deno host, that means pre-staging the
content under a new build id and restarting the server with it.
```

## What it does, in order

It checks everything first, and changes nothing until every check has
passed:

1. **Reads `kixx.lock.json`**, which records what your project has
   installed.
2. **Finds the plugin**: a directory in `plugins/`, or a plugin the lockfile
   records.
3. **Asks your project's own Kixx** to read the installation. A project
   that is not valid as it is stops the command; fix it first.
4. **Looks for plugins that depend on it.** See
   [When another plugin depends on it](#when-another-plugin-depends-on-it).
5. **Compares the plugin's files with the lockfile.** See
   [When the plugin's files were changed](#when-the-plugins-files-were-changed).
6. **Asks your project's own Kixx** what the generated files hold without
   the plugin. This is the last check before the deletion.

Then it changes your project, in this order:

1. **Deletes `plugins/<plugin>/`**, and `plugins/` too when that leaves it
   empty.
2. **Rewrites the generated files**: the registries, the routes, and
   `example.env.secrets`, as [`kixx-dev generate`](commands.md#generate)
   writes them.
3. **Rewrites `kixx.lock.json`** without the plugin.

After [`kixx-dev add`](add.md) and then `remove` of the same plugin, every
file of your project is what it was before, except
`cloudflare-config.jsonc`: it keeps the resource names `add` wrote. If you
never committed the plugin, the removal leaves nothing of its own to
commit, and `git status` shows that one file.

## What it leaves, and how to clean up

`remove` never deletes anything you might want back. It lists each of
these when the plugin has one:

- **Config sections.** A section the plugin read, still in an environment
  of `cloudflare-config.jsonc` or `node-config.jsonc`. Nothing reads it
  once the plugin is gone. Delete the member from each environment when you
  like.
- **Cloudflare resources.** Each KV namespace and D1 database the plugin
  declared, with the name and the id your config records for each
  environment, and each R2 bucket with its name. A bucket marked as shared
  is one bucket that every environment uses. They hold the plugin's data. Delete them in the Cloudflare
  dashboard when you no longer need it; `kixx-dev` never deletes one.
- **Data on a Node.js or Deno host.** The plugin's files under your app's
  data directory. "Its default settings on Node.js and Deno were" shows
  where the plugin kept them by default, such as
  `data/document-store.sqlite`. Delete them on each host.
- **Secrets.** `remove` prints the names, never a value. A secret stays on
  each environment's Worker until you delete it in the Cloudflare
  dashboard, and in each `.env.<environment>.secrets` file until you delete
  its line. [`kixx-dev cloudflare provision`](cloudflare.md) lists a secret
  on the Worker that your app no longer declares.

It also can't see your own code. Code in `app/` that imports from
`plugins/<plugin>/` fails once the directory is gone, and so does a
migration in `app/app.json` that uses the plugin. Change them before you
commit.

**A Durable Object class stays on each environment that was deployed with
the plugin, with everything it stored.** Cloudflare refuses an upload that
drops such a class, so [`kixx-dev deploy`](deploy.md#when-a-deploy-is-refused)
stops with Cloudflare's error `100402`. When the plugin declared a class,
`remove` names your environments and prints the member to add to the
`WORKER` block of each one that had the plugin:

```
    "deletedDurableObjects": [ "JobQueueStore" ]
```

**The next deploy then permanently deletes the class and its data there.**
`remove` never writes the entry for you. See
[Retiring a Durable Object class](deploy.md#retiring-a-durable-object-class),
also for installing the plugin again.

The last note is about the code fingerprint. The commit changes your
project's code, so a running environment refuses content-only publishes
from it until its code is deployed again. See
[env.md](env.md#the-note-about-the-code-fingerprint).

## When another plugin depends on it

A plugin names the plugins it depends on in its `plugin.json`. `remove`
refuses a plugin while another plugin in your project depends on it, exits
`30`, and changes nothing:

```
$ kixx-dev remove doc-store
The "doc-store" plugin can't be removed: the notes plugin depends on it. Nothing
was changed, and --force does not override this. Remove that plugin first:

    kixx-dev remove notes

```

`--force` doesn't change this. Remove each plugin that depends on it first.

## When the plugin's files were changed

`kixx.lock.json` holds a digest of every file a plugin was installed with.
When the files in `plugins/<plugin>/` are not those files, `remove` exits
`31`, lists each difference, and changes nothing:

```
$ kixx-dev remove doc-store
The files in plugins/doc-store/ are not the files kixx.lock.json records for the
"doc-store" plugin. Nothing was changed.

  changed  plugins/doc-store/plugin.js
  added    plugins/doc-store/notes.txt
  missing  plugins/doc-store/README.md

Removing the plugin deletes plugins/doc-store/ and everything in it. Keep what
you want to keep, then run the command again with --force:

    kixx-dev remove doc-store --force

```

The deletion can't be undone by `kixx-dev`, so it is yours to confirm. Copy
out what you want to keep, or commit it, then run the command with
`--force`. The message lists at most 20 files; `--json` carries them all.

**Dotfiles are not checked.** A file or directory whose name starts with a
dot, such as `.DS_Store`, is never recorded in the lockfile. It doesn't
cause this refusal, and it is deleted with the rest of the directory,
without `--force`.

## A plugin of your own

A plugin you wrote yourself is a directory in `plugins/` that the lockfile
doesn't record. `remove` takes it out the same way, but it has no record to
compare the files with, so every file counts as added and it asks for
`--force`:

```
$ kixx-dev remove notes
kixx.lock.json doesn't record a "notes" plugin, so every file in plugins/notes/
counts as added. Nothing was changed.

  added    plugins/notes/notes.js
  added    plugins/notes/plugin.json

Removing the plugin deletes plugins/notes/ and everything in it. Keep what you
want to keep, then run the command again with --force:

    kixx-dev remove notes --force

```

With `--force` it deletes the directory and rewrites the generated files.
The lockfile never recorded the plugin, so it is left unchanged.

## If it is interrupted

`remove` deletes the directory first and writes the lockfile last. If it
stops in between, by a full disk for example, it undoes nothing. Run it
again:

- **The directory is gone.** The lockfile still records the plugin, so the
  second run finds it, rewrites the generated files and the lockfile, and
  needs no `--force`. It can't list what the plugin leaves, because the
  plugin's manifest is gone with the directory.
- **Part of the directory is left.** The second run reports the deleted
  files as missing and exits `31`. Run it with `--force`.

## When it stops

Each of these changes nothing. All but two exit `2`:

- **No `kixx.lock.json`, or one it can't read.** Restore it from git. A
  lockfile written by a newer `kixx-dev` needs that newer `kixx-dev`.
- **A plugin your project doesn't have.** The message lists the ones it
  has. The name is a directory in `plugins/`, never a path.
- **A project that is not valid as it is**, such as one with a broken
  `plugin.json`, in this plugin or another. The message names the file and
  the problem, and `--force` doesn't change this. Fix the file first. When
  the broken file is the plugin's own, you can delete its directory
  yourself instead, then run `remove` again to finish (see
  [If it is interrupted](#if-it-is-interrupted)), or
  [`kixx-dev generate`](commands.md#generate) for a plugin of your own.
- **Another plugin depends on it**: exit `30`. See
  [above](#when-another-plugin-depends-on-it).
- **The plugin's files were changed**: exit `31`, unless you pass
  `--force`. See [above](#when-the-plugins-files-were-changed).
- **A `node-config.jsonc` or `cloudflare-config.jsonc` it can't parse.**
  It reads both to list what the plugin leaves. Fix the file first.

## A project made for Node.js only

In a project with no `cloudflare-config.jsonc`, `remove` lists no
Cloudflare resource and gives no warning about a Durable Object class. A
secret is named for the environment's `.env.<environment>.secrets` file
only.

## `--json`

`remove` never prompts, so it runs the same under `--json`. `data` is:

```json
{
  "plugin": "doc-store",
  "version": "7.0.0-alpha.2",
  "forced": false,
  "removedFiles": 41,
  "files": [
    { "path": "node-registry.generated.js", "action": "updated" },
    { "path": "cloudflare-registry.generated.js", "action": "updated" },
    { "path": "cloudflare-durable-objects.generated.js", "action": "unchanged" },
    { "path": "routes.generated.js", "action": "updated" },
    { "path": "example.env.secrets", "action": "unchanged" },
    { "path": "kixx.lock.json", "action": "updated" }
  ],
  "remains": {
    "config": [
      { "file": "cloudflare-config.jsonc", "environment": "production", "key": "DOCUMENT_STORE" }
    ],
    "cloudflare": {
      "kvNamespaces": [],
      "d1Databases": [
        { "config": "DOCUMENT_STORE", "environment": "production", "databaseName": "my-site-document-store", "databaseId": null }
      ],
      "r2Buckets": [],
      "durableObjects": []
    },
    "secrets": [],
    "nodeDefaults": [
      { "key": "DOCUMENT_STORE", "value": { "path": "data/document-store.sqlite" } }
    ]
  },
  "nextSteps": [
    "Commit the changes:\n    git rm -r -q --cached --ignore-unmatch plugins/doc-store\n    git add node-registry.generated.js cloudflare-registry.generated.js routes.generated.js kixx.lock.json\n    git commit -m \"Remove the doc-store plugin\""
  ],
  "warnings": [
    "Only the plugin's code was removed. What it stored is untouched: its files under the app's data directory on Node.js and Deno, and its Cloudflare resources. Delete them yourself when you no longer need the data.",
    "App code that imports from plugins/doc-store/, and a migration in app/app.json that uses it, fails until you change it.",
    "Committing these changes gives the project a new code fingerprint. An environment that is already running then refuses content-only publishes from the new commit until its code is deployed again. On Cloudflare, \"kixx-dev deploy -e <environment>\" does that. On a Node.js or Deno host, that means pre-staging the content under a new build id and restarting the server with it."
  ]
}
```

- `version` is the version the lockfile recorded, or the one in the
  plugin's manifest for a plugin of your own, or `null` when neither has
  one.
- `forced` is whether you passed `--force`.
- `removedFiles` is the number of files deleted with `plugins/<plugin>/`,
  dotfiles included. It is `0` when the directory was already gone.
- `files` holds each generated file, then `kixx.lock.json`. `action` is
  `created`, `updated`, or `unchanged`.
- `remains.config` holds each of the plugin's config sections that an
  environment of a config file still has.
- `remains.cloudflare.kvNamespaces` entries are
  `{ config, environment, namespaceName, namespaceId }`, and `d1Databases`
  entries `{ config, environment, databaseName, databaseId }`: one for each
  resource the plugin declared, in each environment of
  `cloudflare-config.jsonc`. A name or an id is `null` when the environment
  records none. `r2Buckets` entries are
  `{ config, environment, bucketName, shared }`: one for each bucket in each
  environment, the ones your own config added included. `config` is the
  bucket's own path, and `shared` is `true` for the one bucket that every
  environment uses. `durableObjects` entries are `{ className, config }`.
  All four are empty in a project with no `cloudflare-config.jsonc`.
- `remains.secrets` holds the names of the plugin's secrets. A secret's
  value is never in the output.
- `remains.nodeDefaults` holds the default of each of the plugin's config
  sections on Node.js and Deno.
- Every list of `remains` is empty when the plugin's directory was already
  gone, or held no `plugin.json`.
- A step in `nextSteps` is an instruction that ends with a colon, then one
  or more lines indented four spaces. The `git add` line is left out when
  no file changed.

Two refusals carry `data` beside the error:

- Exit `30`, `PluginInUse`: `{ "plugin", "dependents" }`. `dependents`
  names each plugin that depends on it.

  ```json
  {"ok":false,"command":"remove","error":{"code":"PluginInUse","exitCode":30,"message":"The \"doc-store\" plugin can't be removed: the notes plugin depends on it. Nothing was changed, and --force does not override this. Remove that plugin first:\n\n    kixx-dev remove notes\n"},"data":{"plugin":"doc-store","dependents":["notes"]}}
  ```

- Exit `31`, `PluginFilesEdited`:
  `{ "plugin", "changed", "missing", "added" }`. Each list holds paths from
  the project root, sorted.

  ```json
  {"ok":false,"command":"remove","error":{"code":"PluginFilesEdited","exitCode":31,"message":"The files in plugins/doc-store/ are not the files kixx.lock.json records for the \"doc-store\" plugin. Nothing was changed.\n\n  changed  plugins/doc-store/plugin.js\n  added    plugins/doc-store/notes.txt\n  missing  plugins/doc-store/README.md\n\nRemoving the plugin deletes plugins/doc-store/ and everything in it. Keep what you want to keep, then run the command again with --force:\n\n    kixx-dev remove doc-store --force\n"},"data":{"plugin":"doc-store","changed":["plugins/doc-store/plugin.js"],"missing":["plugins/doc-store/README.md"],"added":["plugins/doc-store/notes.txt"]}}
  ```

## Exit codes

`0` when the plugin is removed. `30` and `31` as above. `2` for every other
refusal, and `3` outside a project. The full table is in
[commands.md](commands.md#exit-codes).
