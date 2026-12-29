Scaffold and Lockfile
=====================

One module writes every Kixx project: `lib/scaffold/write-project.js`. `kixx-dev new` calls it, and so do the repository's `tools/build-project.js` and `tools/build-test-app.js` (through `tools/lib/assemble-project.js`), so the unit suite, the test app, and CI check what `new` writes (A-ONE-WRITER).

The Writer
----------

`checkTargetDirectory(directory)` resolves when the directory doesn't exist or is empty. It throws `DirectoryNotEmptyError` (a `UsageError` with code `DirectoryNotEmpty`) when the directory holds anything, and a `UsageError` when the path is a file. `new` calls it before anything else. The tools have their own check instead: they replace a directory holding their `.kixx-assembled` marker.

`writeProject({ payload, targetDirectory, name, targets, theme, plugins, overlays, loadProjectTooling, fileSystem })` writes into an existing directory and never deletes. It reads from a payload (see "The Payload" in `packaging-and-runtimes.md`), and in order:

1. Copies the skeleton. `gitignore` is written as `.gitignore`. When `targets.cloudflare` is false, `cloudflare-server.js` and `cloudflare-config.jsonc` are left out; every project gets the Node.js entry point and config, which `kixx-dev dev` runs (OP1). The project name is substituted (below).
2. Copies core to `kixx/`.
3. Copies each plugin in `plugins`, and every plugin those depend on, to `plugins/<name>/`, byte for byte, a dependency before its dependents (below). The default is none, which is the `core` preset.
4. Copies the theme's `pages/`, `templates/`, `static-assets/`, and `public/` to the project root. The rest of a theme, such as its README, stays behind (THM-2).
5. Writes an empty `.env.development.secrets`, which the skeleton's `.gitignore` ignores (SCAF-8).
6. Writes `.kixx/config.json`, which maps `production` to `main` (GIT-2), with the serializer `lib/environments/project-settings.js` uses, so `kixx-dev env create` later changes only the member it adds. The writer makes this file itself because the payload reader skips every name that starts with a dot. The skeleton's `.gitignore` ignores everything else in `.kixx/` (`.kixx/*`, then `!.kixx/config.json`), with the same lines `env create` adds to an older project.
7. Runs `overlays(targetDirectory)`, if given. The test-app builder adds its own plugin, its Cloudflare config, its `/about` page, and the probe's imports there.
8. With plugins and `targets.cloudflare`, names the KV namespaces, D1 databases, and R2 buckets those plugins declare, in every environment of `cloudflare-config.jsonc` (`listPluginResources()` and `planResourceConfig()` in `lib/plugins/resource-config.js`, over the project's own `readInstallation()`). It runs after the overlays, so a config file an overlay replaced gets the names too, and a name the file already has is kept. With no plugins it reads no installation and changes nothing.
9. Generates the registries, the routes, and `example.env.secrets` with the new project's own tooling: `loadProjectTooling(targetDirectory)`, then `tooling.writeProjectFiles()`, as `kixx-dev generate` does. The generator finds the plugins on disk.
10. Writes `kixx.lock.json`, last, so it hashes what is on disk, plugins and overlays included.

It resolves `{ files, warnings }`. `files` is the sorted POSIX paths it wrote itself, plugins included; an overlay's files aren't listed. `warnings` holds one line for each resource name step 8 wrote as a placeholder because an environment records no Worker name; a project from the skeleton has none.

**Plugins** come from the payload through two modules in `lib/plugins/`, which `kixx-dev add` shares:

- `resolvePluginClosure({ payload, names, isInstalled })` (`plugin-closure.js`) resolves the plugins to install: each name and everything it depends on, each once. It reads `version` and `dependencies` from `plugins/<name>/plugin.json` as JSON and validates nothing else; `dependencies` that aren't a list of names count as none. The order is the one the project's resolver gives an installation: repeatedly the plugin, first by name, whose dependencies are all placed. A name the payload lacks is a `UsageError` listing `payload.listPlugins()`. A dependency the payload lacks is a `UsageError` naming both plugins, unless `isInstalled(name)` says the project has it; the writer's project has none. A cycle ends: its plugins are returned, and the project's resolver reports it. A name reaches a payload path only after it matched `listPlugins()`.
- `readPluginFiles({ payload, name })` (`plugin-files.js`) resolves every file of the plugin as `{ path, bytes, digest }`, with `path` from the project root and `digest` as the lockfile records it, so a caller can read everything before it writes anything. `writePluginFiles({ directory, files, fileSystem })` writes each one unchanged.

The writer refuses an unknown plugin before it writes the first file.

**The project name** comes from the directory (`lib/scaffold/project-name.js`, `deriveProjectName()`): the basename, lowercased, with each run of characters outside `[a-z0-9]` turned into one `-`, and `-` trimmed from both ends. It must match `^[a-z][a-z0-9-]{0,62}$`, which fits a Cloudflare Worker name on a workers.dev subdomain (63 characters at most, not starting or ending with a dash), or it is refused with a `UsageError`. `my-site` and `My Site!` both give `my-site`; `2027` is refused. There is no `--name` flag.

**Substitution** is plain string replacement. Each token must occur exactly once in its file, or the writer throws: a mismatch means the skeleton changed without the writer.

| File | Token | Becomes |
|---|---|---|
| `README.md` | `# kixx-app` (its title) | `# <name>` |
| `node-config.jsonc` | `"name": "kixx-app"` | `"name": "<name>"` |
| `cloudflare-config.jsonc` | `"name": "kixx-app"` | `"name": "<name>"` |
| | `replace-with-worker-name` | `<name>` |
| | `replace-with-key-value-namespace-name` | `<name>-key-value-store` |
| | `replace-with-content-namespace-name` | `<name>-content-store` |
| `virtual-hosts.js` | `name: 'kixx-app'` | `name: '<name>'` |

The `replace-with-...-id` placeholders stay until `kixx-dev cloudflare provision` (S19) fills them.

The Lockfile
------------

`kixx.lock.json` records what a project was written from (D4). `lib/lockfile/lockfile.js` computes it from disk (`createLockfile({ directory, fileSystem })`) and serializes it (`serializeLockfile()`). Version 1:

```json
{
    "files": {
        "kixx/assertions/mod.js": "<64 lowercase hex: the SHA-256 of the file's bytes>",
        "kixx/plugin.json": "..."
    },
    "kixx": {
        "version": "7.0.0-alpha.0"
    },
    "lockfileVersion": 1,
    "plugins": {
        "integration-probe": {
            "version": "7.0.0-alpha.0"
        }
    }
}
```

- `kixx.version` is from the project's `kixx/plugin.json`.
- `plugins` maps each installed plugin to its `plugin.json` version. An installed plugin is a directory directly under `plugins/` that holds a `plugin.json`.
- `files` covers every file under `kixx/` and under each installed plugin's directory, by POSIX path from the project root. Names starting with `.` are skipped, as the payload skips them.
- Theme, skeleton, generated, and app files are left out. The project owns them (D31, THM-2).
- Object keys are sorted at every level, with 4-space indentation and a trailing newline, so two writes of the same tree are byte-identical.
- The digests use `sha256HexBytes()` from `lib/canonical-hash.js`, as the payload index does.
- It holds hashes only: `upgrade` downloads the recorded version's payload as its merge base (D39).
- No project test reads it, and nothing stops an edit to a vendored file (D54). The lockfile is how a command finds the edit: a file whose bytes no longer match its digest was changed after it was written.

The same module reads, checks, and edits a lockfile:

- `readLockfile({ directory, fileSystem })` resolves the parsed lockfile. It throws a `UsageError` that names the file when it is missing, can't be read, is not valid JSON, or is not the version 1 shape (restore it from git), and when its `lockfileVersion` is another number (a newer `kixx-dev` wrote it; use that one).
- `verifyLockfile({ lockfile, directory, fileSystem, roots })` compares the files under the directories in `roots` (POSIX paths from the project root, such as `plugins/doc-store`) with the lockfile, and resolves `{ changed, missing, added }`, each a sorted list of paths. `changed` is recorded and on disk with other bytes, `missing` is recorded and not on disk, and `added` is on disk and not recorded. A root that doesn't exist gives every file recorded under it as missing. It hashes raw bytes and skips names starting with `.`, as `createLockfile()` does, with the same walker (`walkFiles()` in `lib/payload/directory-payload.js`), so a dotfile is never changed, missing, or added. A symbolic link counts as changed where a file was recorded and as added anywhere else. Files outside the roots aren't looked at; there is no whole-project mode.
- `setLockfilePlugin(lockfile, { name, version, files })` returns a lockfile with that plugin's version and with `files` (path to digest) in place of whatever was recorded under `plugins/<name>/`. `removeLockfilePlugin(lockfile, name)` returns one without the plugin and without its files. Neither changes its argument or any other entry, and both match on `plugins/<name>/`, so `doc` never matches `doc-store`.

**Edit a lockfile; don't recompute it.** For an unedited project, `setLockfilePlugin()` after a plugin's files are on disk gives exactly what `createLockfile()` would. For an edited one it doesn't, and that is the point: `createLockfile()` would record today's bytes of an edited core file as pristine, and the edit could no longer be found. Only the project writer, which has just written every vendored file, computes a lockfile from disk.

`kixx-dev add` records a plugin with `setLockfilePlugin()`. `kixx-dev remove` checks a plugin's directory with `verifyLockfile()` before it deletes it, and drops the plugin with `removeLockfilePlugin()`. Both are in `lib/plugins/`; see "Check, Then Act" in `docs/architecture.md`.

The `new` Flow
--------------

`lib/scaffold/create-project.js` (`createProject()`) is all of `kixx-dev new`; `commands/new.js` only wires the flags to it. In order:

1. Resolve `<dir>`, derive the name, and check `--preset`, `--targets`, and `--repository`. Nothing is read from disk yet.

   A preset is its list of plugins: `PRESET_PLUGINS` maps `core` to none, `website-studio` to `doc-store`, `object-store`, `admin`, and `studio`, and `application` to `doc-store`, `object-store`, `job-queue`, and `admin`. `createProject()` passes the list to `writeProject()` as `plugins`, so a preset is `new` plus those plugins and nothing else. `PRESETS` holds the presets `--preset` accepts, which is `core` alone until the payload carries every plugin of another list; the other two are refused as not available in this version, and nothing prompts for a preset while one is selectable.
2. `checkTargetDirectory()` (exit 11), then `checkGitReady()` from the nearest existing ancestor of `<dir>` (exit 12).
3. Locate the payload and check `--theme` against `payload.listThemes()`.
4. Prompt for the targets and the repository, only when there is no `--yes`, no `--json` (the runner passes `json` to the command), and `input.isTTY` is true. Otherwise print one line naming the defaults taken.
5. Make the directory, `writeProject()`, `initRepository()`, and `commitAll()`. Any failure here removes what was written (the directory and its parents too, if `new` made them). A failed cleanup is reported beside the failure, never in its place. A git step's `Error` becomes `GitFailedError` (exit 2); anything else is rethrown.
6. `installDependencies()` unless `--no-install`: `InstallFailedError` (exit 13).
7. With a repository, `addRemote()` and `pushMain()`: `PushFailedError` (exit 14).

Errors 13 and 14 carry the success data as `data`. git's own stdout is dropped (the commit lists every file); its stderr and the installer's output go to the command's streams. `initRepository()` also runs `git symbolic-ref HEAD refs/heads/main`, because a git template holding a `HEAD` file makes `git init` ignore `--initial-branch`. The refusals are in `lib/scaffold/errors.js`; `DirectoryNotEmptyError` is beside its check in `write-project.js`.

Tests: `test/lib/scaffold/create-project.test.js` drives every path with fakes. `test/commands/new-end-to-end.test.js` runs `kixx-dev.js new --yes --no-install --json` in a child process with real git and an isolated identity (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`), on Node.js and on Deno with the installed permissions, then `check` and `render /` against the result. Real installs run only in CI.
