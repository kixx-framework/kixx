Kixx Devkit Commands
====================

How the `kixx-dev` CLI finds and runs a command, what a command reports, and what you need to write to add one. Paths are relative to `devkit/`.

Every command follows one contract: it is found in one registry, run by one runner (`lib/run-cli.js`), reports through one `--json` envelope, and exits with a code from one table.

**The `--json` output and the exit codes are a stable interface.** Scripts and agents parse them. Change them by addition only: never rename or remove a field, change a field's type, or change what a number means.


Command Names and the Registry
------------------------------

A command name is one word or two:

```
kixx-dev <command> [options] [...args]            # dev, generate
kixx-dev <group> <command> [options] [...args]    # release list, local create
```

The first word of a two-word name is a **group**. No name is both a command and a group.

`commands/index.js` is the registry. Its default export is one flat map from command name to command class, in the order help lists the commands. Its `groups` export maps each group to a one-line description:

```js
import DevCommand from './dev.js';
import GenerateCommand from './generate.js';
import LocalCreateCommand from './local/create.js';
import createPlaceholderCommand from '../lib/placeholder-command.js';

export const groups = Object.freeze({
    local: 'Throwaway local instances of the app',
    release: 'Release history and emergency rollback',
});

export default Object.freeze({
    'generate': GenerateCommand,
    'dev': DevCommand,
    'local create': LocalCreateCommand,
    'local seed': createPlaceholderCommand('Create the root admin of a local instance'),
});
```

**The tree is the CLI-5 table** of REQUIREMENTS.md, plus `generate`: 32 names. Twenty-six work in this version (`new`, `add`, `remove`, `generate`, `dev`, `check`, `routes`, `render`, `publish`, `deploy`, `release list`, `release assign`, `env create`, `env list`, `deploy-key generate`, `deploy-key rotate`, `cloudflare provision`, `secrets set`, `secrets rotate`, `media upload`, `admin migrations`, `admin jobs`, and `local create`, `start`, `list`, and `destroy`). The other 6 are placeholders (see "Placeholders"). `test/commands/tree.test.js` holds every name and whether it works, so adding or removing a command, or building a placeholder, means changing that test in the same change. The v6 names with no row (`dev start`, `app publish`, the `cloudflare` worker commands, and so on) are gone, with no alias.

A one-word command lives at `commands/<name>.js`. A two-word command lives at `commands/<group>/<name>.js`.

The CLI never reads the `commands/` directory. Static imports keep every command in the module graph, which is what lets the CLI run when installed from JSR, where there is no local directory to read.

`test/commands/index.test.js` fails when a module under `commands/` is not registered under the name its path stands for, when a name is malformed or is both a command and a group, when a group has no description or no command, or when a command breaks the static contract below.


How a Command Line Is Read
--------------------------

`cli.js`'s `main(argv)` only passes the arguments, the working and home directories, the process streams, the registry, and the project tooling loader to `runCli()`; `kixx-dev.js` calls it with `process.argv` and sets `process.exitCode` to what it resolves (`create-kixx` calls it too, through `kixx-dev/cli`). Everything else is in `lib/run-cli.js`, so tests run the whole contract in process with fake streams and a fake registry.

1. The **global flags** are taken off the command line, wherever they are: `--help` (`-h`), `--version` (`-v`), and `--json`. They work with or without a command. No command may declare `help`, `version`, `json`, `-h`, or `-v`.
2. `--version` prints the version and stops.
3. The **command words** are the leading tokens before the first flag. The runner tries the first two words as a name, then the first word.
4. With no match: `--help` alone prints every command, and `<group> --help` prints the group's commands. Anything else is a usage error (exit 2) that lists what exists on stderr.
5. `--help` with a command prints that command's help and stops. Nothing is loaded for help, so it works outside a project and in a directory with broken settings.
6. Otherwise the remaining tokens are parsed with the command's `options` and the positionals are split.
7. A command that declares `requiresProject` or `requiresTooling` then gets its project (next section). Any other command is constructed with its streams and `cwd` alone.
8. The command is constructed and run.


Finding the Project
-------------------

A command that sets `static requiresProject = true` runs inside a Kixx project. For it, and only for it, the runner does this, in order:

1. **Start directory.** The optional trailing `[directory]` argument, resolved against the working directory, or the working directory itself. A directory that does not exist exits 2.
2. **Discovery** (`lib/project/find-project.js`). The project is the nearest directory, at or above the start directory, that holds `kixx/plugin.json`. So a command works from any subdirectory of a project. With none found, `ProjectNotFoundError` exits 3. The `.kixx/` settings directory does not mark a project: a fresh clone has none.
3. **The version gate** (`lib/project/project-version.js`). The runner reads `version` from `kixx/plugin.json` as data, before any project code is loaded. A project is supported when its major version equals that of `OLDEST_SUPPORTED_PROJECT_VERSION` (`7.0.0`) and its version is at least that, with a prerelease tag ignored: `7.0.0-alpha.0` passes. Anything else, a manifest that is not JSON, or one with no valid `version`, is `UnsupportedProjectVersionError`, exit 3, with a message that names both versions and what to do. A supported project that is newer than this `kixx-dev` runs, after one line on stderr saying so.
4. **Settings** (`lib/config-loader.js`). `~/.kixx/` merged under `<project>/.kixx/`. A project needs no `.kixx/` directory. When the project is the home directory, the one `.kixx/` is loaded once. Then `requiredConfig` and `requiredSecrets` are checked.
5. **Tooling**, only for `static requiresTooling = true` (`lib/project/load-project-tooling.js`). The runner imports the project's tooling entry and two adapter modules from the project's own `kixx/`, and passes the command a frozen bag as `tooling`:

   ```js
   const {
       tooling,
       createProjectFileSystem,
       createFileSystemContentSource,
       loadVirtualHosts,
       loadApplication,
       loadDeployKey,
       loadBuildId,
       loadConfigReader,
       loadSecretNames,
   } = this.#tooling;
   ```

   - `tooling` is the project's `kixx/tooling/mod.js`: the generator, the manifest readers, the content compiler, the path classifier, and `describeVirtualHosts()`.
   - `createProjectFileSystem(projectDirectory)` is from `kixx/adapters/node/tooling/lib/project-file-system.js`.
   - `createFileSystemContentSource(projectDirectory)` is from `kixx/adapters/node/content-compiler/lib/file-system-content-source.js`.

   A missing module, or a tooling module without an export the devkit calls (`REQUIRED_TOOLING_EXPORTS`), exits 3 and names it. When you call a tooling export for the first time, add its name to that list and to `test/conformance/project-tooling.test.js`.

   **Require only what 7.0.0-alpha.2 exported.** Projects scaffolded from that version exist, and one can't take a new core export until `kixx-dev upgrade` is built. So the list holds only functions that version's tooling entry exported, and the same conformance test fails when it holds another. Reach a core function the entry didn't export through a lazy function over its own module, as `loadDeployKey()` and `loadBuildId()` do, and only when that version has the module. `REQUIRED_TOOLING_EXPORTS` holds only functions: read a constant off `tooling` where it is used, and throw `UnsupportedProjectVersionError` when it is missing, as `readContentContract()` in `lib/publishing/negotiate-capabilities.js` does.

   The last four are async functions that load more of the project. None imports anything until a command calls it, so a command that only reads content never loads app code and can't fail on it, and no command pays for a module it doesn't use:

   - `loadVirtualHosts()` imports the project's `virtual-hosts.js`, which imports its routes modules, and resolves the default export: the Array of virtual host specifications. Nothing is booted. It is for `routes`.
   - `loadApplication()` imports `node-registry.generated.js`, `app/app.js`, and core's `kixx/adapters/node/server/lib/build-node-application.js`, and resolves a frozen `{ registry, app, buildNodeApplication }`. `registry` and `app` are the module namespaces, as the project's `node-server.js` passes them. It is for `render`.

   - `loadDeployKey()` imports core's `kixx/deploy-key/mod.js` and resolves a frozen `{ generateDeployKey }`. It is for `deploy-key generate`. The module is not part of the tooling entry; a project without it, or without the function, exits 3.
   - `loadBuildId()` imports core's `kixx/utils/build-id.js` and resolves a frozen `{ isValidBuildId }`: the rule a server checks its own `BUILD_ID` with when it starts. It is for `publish`, which calls it only when it is given `--build-id`. The module is not part of the tooling entry either; a project without it, or without the function, exits 3.
   - `loadConfigReader()` imports core's `kixx/config/read-config.js` and resolves a frozen `{ readConfig }`, so the Cloudflare commands merge the manifests' defaults under an environment's block as the app does. `loadSecretNames()` imports core's `kixx/config/secrets-manifest.js` and resolves a frozen `{ compareSecretNames }`. Both modules are in 7.0.0-alpha.2; a project without one, or without the function, exits 3.

   A missing `virtual-hosts.js` or `app/app.js` is a `UsageError` (exit 2) that names the file. A missing `node-registry.generated.js` is a `UsageError` that says to run `kixx-dev generate`. A missing `build-node-application.js`, or one without `buildNodeApplication()`, exits 3 like the other core modules. An error a project module throws while it loads is not wrapped: it exits 1 with its stack, which names the file and line.

This is how one `kixx-dev` works across project versions: framework logic comes from the project, never from a copy in the devkit. Three rules follow.

- **The loader is the only module with a dynamic `import()`**, and it imports only those eleven modules: the tooling entry and the two adapter modules for every `requiresTooling` command, and the eight the six lazy functions name. Never an entry point, and never a plugin by name. `test/import-hygiene.test.js` pins the list, and checks that nothing else in the devkit imports from outside it.
- **Never use `instanceof` on something project code made or threw.** Its classes come from the project's copy of Kixx, so they are never a devkit class. Match an error by `error.name`, and check a value by its shape.
- **A command takes `tooling` as a constructor argument and never imports core.** Its unit test passes a fake.

`--help`, `--version`, a placeholder, and a command without `requiresProject` never read `kixx/plugin.json`, load settings, or call the loader.


The Command Module
------------------

A command module default-exports a class. Static properties declare everything the runner needs to know *before* constructing it (help text, argument parsing rules, and required settings), so a command never runs partially configured.

```js
import process from 'node:process';
import { listInstances, resolveInstancesDirectory } from '../../lib/local/instance-store.js';

export default class LocalListCommand {

    static description = 'List the local instances in the target';

    static options = {
        target: {
            type: 'string',
            short: 't',
            description: 'Directory holding instances/; default <app>/.kixx',
        },
    };

    #projectDirectory;
    #output;

    constructor(args) {
        const { projectDirectory, output = process.stdout } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#output = output;
    }

    async run(options) {
        const instancesDirectory = resolveInstancesDirectory({
            sourceDirectory: this.#projectDirectory,
            target: options.target,
        });

        const instances = await listInstances({ instancesDirectory });

        for (const { name, port } of instances) {
            this.#output.write(`${ name }  ${ port }\n`);
        }

        return { instances: instances.map(({ name, port }) => ({ name, port })) };
    }
}
```

### Static properties

**`description`**: a sentence or paragraph shown by `--help` and in command lists. Required. Descriptions are put on one line and re-wrapped to the help line width, so the indentation of a template literal is irrelevant.

**`options`**: passed straight to `node:util` `parseArgs` as its `options` config, so `type` (`'string'` or `'boolean'`), `short`, `multiple`, and `default` all behave as documented there. A `multiple` option reaches `run()` as an array, or `undefined` when it isn't given. The extra `description` key is used only for help. Negated boolean flags (`--no-foo`) are enabled. Never declare a global flag.

**`positionals`**: an optional array of required leading arguments, each `{ name, description }`:

```js
static positionals = [
    { name: 'name', description: 'Instance name' },
];
```

Every declared positional is required. A `requiresProject` command also takes the optional trailing `directory`, which the runner owns and uses to find the project: usage reads `kixx-dev local create [options] <name> [directory]`, and help lists the declared positionals before `directory`. A command that runs outside a project takes no `directory`, and one given to it is a usage error. Names match `^[a-z][a-z0-9-]*$`, are unique, and are never `directory`. A missing value or an extra argument is a usage error. Take anything optional as an option, never as a positional.

**`requiredConfig`**: dotted key paths which must be present in the merged `.kixx/config.json` layers.

**`requiredSecrets`**: dotted key paths which must be present in the merged `.kixx/secrets.json` layers.

Each check runs before construction. A missing value is a usage error naming the command, the missing key paths, and the files they belong in. Settings are loaded only inside a project, so a command that declares either one must also declare `requiresProject`.

**`requiresProject`**: `true` for a command that runs inside a project. The runner finds the project, checks its version, loads the settings, accepts the trailing `[directory]`, and passes `projectDirectory`, `config`, and `secrets`. See "Finding the Project".

**`requiresTooling`**: `true` for a command that calls the project's own Kixx code (`generate` runs the generator; `check` runs the content compiler; `routes` describes the route table; `dev` and `local start` classify changed paths; `local create` parses `example.env.secrets`; `env create` parses the two config files and, for an environment new to `cloudflare-config.jsonc`, reads the installation for the Cloudflare resources the plugins declare; `add` has the project's validator and generator check and render the installation with the plugin added, then writes the generated files; `remove` reads the installation for what depends on the plugin and what it declared, has the generator render the installation without it, then writes the generated files; `deploy-key generate` makes the key; `deploy-key rotate` makes one and reads the Cloudflare config; `publish` compiles the content, fingerprints the commit, and checks a build id; `deploy` does the same and reads the Cloudflare config and the secrets manifest; `release list` and `release assign` read the content contract the server must speak). It implies `requiresProject`, and the runner also passes `tooling`.

A command with neither runs anywhere. It is given its streams and `cwd`, and nothing else.

**`secretArguments`**: `true` for a command whose value must never be typed on the command line (`secrets set`, `secrets rotate`). Someone will type it there anyway, after the name, where the runner reads it as an extra argument or as the `directory`. For such a command no runner error quotes an argument: the text and the `--json` envelope say an argument was unexpected, or that the last one is not a directory, without showing it.

**`available`**: `false` only on a placeholder (see below). Leave it out of a real command.

`lib/command-registry.js` exports `findCommandProblems()`, which checks these declarations; the registry test runs it on every command.

### Constructor

The runner constructs the class with a single object:

```js
constructor(args) {
    const { projectDirectory, config, secrets, secretsFilepaths, tooling, cwd, input, output, stdout, stderr, json } = args ?? {};
}
```

- `projectDirectory`: the project root, an absolute path. Only with `requiresProject`.
- `config`: the deeply frozen merge of `~/.kixx/config.json` and `<project>/.kixx/config.json`, project layer last. Only with `requiresProject`.
- `secrets`: the same merge for `secrets.json`. Only with `requiresProject`.
- `secretsFilepaths`: the two `secrets.json` paths searched, home layer first (one when the project is the home directory), for messages that say where a secret belongs. Only with `requiresProject`.
- `tooling`: the frozen `{ tooling, createProjectFileSystem, createFileSystemContentSource, loadVirtualHosts, loadApplication, loadDeployKey, loadBuildId, loadConfigReader, loadSecretNames }` loaded from the project. Only with `requiresTooling`.
- `cwd`: the working directory the runner was given. Resolve every relative path from the command line (`--dotenv`, `--target`) against it, never against `process.cwd()`.
- `input`: the stream a command reads answers from; default `process.stdin`. Prompt through `lib/prompt.js`, which refuses when it is not a TTY. Under `--json` a prompt writes to `output`, which is stderr. `cli.js` passes `process.stdin`; a runner given no `stdin` passes an empty stream that is not a TTY.
- `output`: the stream for the command's human-readable text.
- `stdout` and `stderr`: streams for a child process's output, used by the commands that run the app.
- `json`: `true` when `--json` was given. A script or an agent is reading, so a command never prompts under it. Only `new` and `deploy-key generate` read it.

The runner passes nothing else: not the process environment, and not the home directory. A command also accepts any collaborator it wants a test to replace (API client factories, `fileSystem`, `now`). A command that reads an environment variable takes `env = process.env` the same way, as `publish`, `release list`, `release assign`, `admin migrations`, and `admin jobs` do for `KIXX_DEPLOY_KEY`. Default `cwd` to `process.cwd()`, and `input`, `output`, `stdout`, and `stderr` to the process streams, so a test can construct the command with only what it cares about; the runner always passes all of them, so nothing it constructs falls back to those defaults. A command which needs none of this can omit the constructor.

### run()

```js
async run(options, positionals) {}
```

`options` is the parsed flag values. `positionals` is an object keyed by declared positional name (`{}` when the command declares none).

**Return data, not text.** `run()` resolves a plain, JSON-serializable object, which becomes the envelope's `data`, or `undefined`, which becomes `{}`. Never return a secret value. `deploy-key generate` is the one exception, because showing a new key once is its job: under `--json` the envelope is the only place the key appears. Anything else is a defect and exits 1.

What the working commands return:

| Command | `data` |
|---|---|
| `new` | `{ directory, name, preset, theme, targets, kixxVersion, files, lockfile, git: { branch, commit, remote, pushed }, install: { ran, command } }`; `remote` has any URL credentials redacted. `InstallFailedError` and `PushFailedError` carry the same shape as the failure envelope's `data` |
| `add` | What `addPlugin()` resolved, unchanged: `{ plugin, kixxVersion, plugins: [ { name, version, action, fileCount } ], files: [ { path, action } ], config: [ { file, environment, path, value } ], cloudflare: { kvNamespaces: [ { owner, config } ], d1Databases: [ { owner, config } ], r2Buckets: [ { owner, configMap, shared: [ string ] } ], durableObjects: [ { owner, className, config } ] }, secrets: [ { owner, name, required, description } ], migrations: [ { owner, id } ], nextSteps: [ string ], warnings: [ string ] }`. `plugins` holds the plugin and each plugin of the payload it depends on, dependencies first, with `action` `installed` or `unchanged`. `files` holds `cloudflare-config.jsonc` when the project has it, each generated file, and `kixx.lock.json`, with `action` one of `created`, `updated`, or `unchanged`. `config` holds each resource name added. `cloudflare`, `secrets`, and `migrations` hold what those plugins declare, installed in this run or before; never a secret's value. An `r2Buckets` entry is a map of buckets: `configMap` is the map's config path, and `shared` names the members that are one bucket for every environment. Steps and warnings are as `env create`'s. Exit 28 (`KixxVersionMismatchError`) carries `{ plugin, kixxDevVersion, projectVersion }`, and exit 29 (`PluginNotInstallableError`) `{ plugin, plugins, kixxVersion, problems: [ { message, source } ] }` |
| `remove` | What `removePlugin()` resolved, unchanged: `{ plugin, version, forced, removedFiles, files: [ { path, action } ], remains: { config: [ { file, environment, key } ], cloudflare: { kvNamespaces: [ { config, environment, namespaceName, namespaceId } ], d1Databases: [ { config, environment, databaseName, databaseId } ], r2Buckets: [ { config, environment, bucketName, shared } ], durableObjects: [ { className, config } ] }, secrets: [ string ], nodeDefaults: [ { key, value } ] }, nextSteps: [ string ], warnings: [ string ] }`. `version` is the version the lockfile recorded, else the manifest's, else `null`. `forced` is whether `--force` was given. `removedFiles` is the number of files deleted with `plugins/<name>/`, dotfiles included, and `0` when the directory was already gone. `files` holds each generated file and `kixx.lock.json`, with `action` one of `created`, `updated`, or `unchanged`. `remains` is what the plugin leaves, none of it deleted: each of its config sections that an environment of `node-config.jsonc` or `cloudflare-config.jsonc` still holds; each KV namespace and D1 database it declared, for each environment of `cloudflare-config.jsonc`, with the name and id recorded there (`null` when none is, or when it is a placeholder); each R2 bucket, for each environment, its own config's buckets included, where `config` is the bucket's path and `shared` is whether every environment uses the one bucket; its Durable Object classes; its secrets' names, never a value; and the default of each of its config sections on Node.js. Every list of `remains` is empty for a plugin whose directory was gone or held no manifest, and the four under `cloudflare` are empty in a project with no `cloudflare-config.jsonc`. Steps and warnings are as `env create`'s. Exit 30 (`PluginInUseError`) carries `{ plugin, dependents }`, and exit 31 (`PluginFilesEditedError`) `{ plugin, changed, missing, added }`, each a sorted list of paths from the project root |
| `generate` | `{ projectDirectory, files }` |
| `dev`, `local start` | `{ port, environment }`, when the server stops; `port` is the port it bound |
| `local create` | `{ name, port, buildId, directory }`; never the secrets it generates |
| `local list` | `{ instances: [ { name, port, seeded, running } ] }`; `port` and `running` are `null` for an instance directory with no readable metadata |
| `local destroy` | `{ name }` |
| `check` | `{ problemCount, problems, pages, unmatchedFiles }`: the content check's report. A failing check throws `ContentCheckFailedError`, which carries the same report as the failure envelope's `data` |
| `routes` | `{ virtualHosts }`: exactly what the project's `describeVirtualHosts()` returned, so the schema is core's |
| `render` | `{ pathname, baseTemplate, html }`; never the environment the app booted with |
| `env create` | `{ name, branch, origin, files: [ { path, action } ], nextSteps: [ string ], warnings: [ string ] }`. `origin` is `null` when none is recorded. `files` holds each file the command looked after, by its path from the project root, with `action` one of `created`, `updated`, or `unchanged`. A step is an instruction that ends with a colon, then one or more command lines indented four spaces. `warnings` holds the code fingerprint note when a file changed, and a note for each plugin resource whose name was written as a `replace-with-` placeholder |
| `deploy-key generate` | `{ key, hash }`: the new deploy key and its SHA-256 as 64 lowercase hex characters. The one command whose `data` holds a secret. Under `--json` it writes nothing else |
| `env list` | `{ environments: [ { name, branch, origin } ] }`: `production` first, then the rest by name, never `development`. `branch` and `origin` are as recorded, or `null`; `production` with no branch recorded shows `main`. Nothing else is reported: a new field would be permanent |
| `publish` | What `runPublish()` resolved, unchanged: `{ environment, origin, branch, dryRun, intent, buildId, runningBuildId, releaseId, assignmentId, sourceRevision, codeFingerprint, forced, forceReason, reason, unchanged, objects: { total, matched, uploaded }, uploadedResources: [ { type, pathname, hash, size } ], unmatchedFiles }`. `intent` is `publish` (content-only) or `prestage`. `buildId` is the build the Release was assigned to, and `runningBuildId` the build the server runs, or `null`. `releaseId` and `assignmentId` are `null` on a dry run. `forced` is `true` only when the override was sent (on a dry run, when it would be), and `forceReason` is `null` otherwise. `reason` is the reason sent with the assignment: `carry-forward` for a pre-stage of the Release the running build already serves, else `publish`, and `null` on a dry run. `unchanged` is `true` when the build already pointed at the Release; it is always `false` on a dry run. `objects` counts the Release's entries; on a dry run `uploaded` counts what the server lacks. Never the deploy key. A refusal carries its own `data`, listed in `../usage-docs/kixx-dev/publish.md` |
| `deploy` | What `runDeploy()` resolved, unchanged: `{ environment, origin, branch, worker, dryRun, mode, window, recovery, buildId, previousBuildId, sourceRevision, codeFingerprint, forced, forceReason, publish, upload: { versionId, deployed, readBackFailed, moduleCount, sizeBytes, compatibilityDate, plainText, durableObjects: [ { className, bindingName, status } ] }, secrets: { inherited, extra } }`. `mode` is `content` (a content-only publish, `upload` is `null`), `code` (the content staged, then the upload), or `code-first` (the upload, then the content), and `window` says why the code went first: `first-deploy`, `contract-change`, or `recovery` (the running build did not answer and `--allow-downtime` was given), else `null`. `recovery` is `null` unless `--allow-downtime` let the deploy past a refusal; then it is `{ runningBuildUnreachable, newestVersionNotServed, servedVersionId, newestVersionId }`. `buildId` is the build the content was assigned to. `publish` is `publish`'s `data`, and `null` on a dry run of a `code-first` deploy, where the running build can't be asked. On a dry run `upload` is the plan: `versionId` is `null`, `deployed` is `false`, and a Durable Object class the upload would create has the status `pending` (`created` after a real upload, `present` otherwise). `versionId` and `deployed` are `null` when the read after the upload failed. `secrets` holds names only. Never the API token, the deploy key, or a secret value. A refusal carries its own `data`, listed in `../usage-docs/kixx-dev/deploy.md`; a bundling failure's diagnostics are at the envelope's top-level `data.diagnostics` |
| `release list` | `{ environment, origin, runningBuildId, liveReleaseId, liveSourceRevision, releases: [ { releaseId, createdAt, createdBy, objectCount, totalBytes, sourceRevision, live } ], releasesHasMore, activations, activationsHasMore }`: the two names, then what `listHistory()` resolved. `runningBuildId` is `null` when the server runs no build, and `liveReleaseId` and `liveSourceRevision` are `null` when that build has no Release. `releases` is the 20 newest, with `sourceRevision` the commit a Release was first published from, or `null`. `activations` is the running build's 20 newest, each with the attributes the server sent. The two `HasMore` flags say that older ones exist. Never the deploy key |
| `cloudflare provision` | What `provisionEnvironment()` resolved: `{ environment, accountId, worker: { name, action }, kvNamespaces: [ { owner, config, bindingName, namespaceName, namespaceId, action } ], d1Databases: [ { owner, config, bindingName, databaseName, databaseId, action } ], r2Buckets: [ { owner, config, bucket, bindingName, bucketName, shared, action } ], durableObjects: [ { owner, className, config, bindingName, status } ], secrets: { deployKeyHash, deployKeySource, set: [ { name, source } ], unchangedFromFile, optionalNotSet, extra, versionId, deployed, readBackFailed }, workersDev: { url, action }, customDomain, origin: { value, action }, files: [ { path, action } ], nextSteps: [ string ], warnings: [ string ] }`. `worker.action` is `created` or `verified`; a KV namespace's `action` is `created`, `adopted`, or `verified`, and so is a D1 database's (`d1Databases` is empty when no plugin declares one); an R2 bucket's is `created` or `verified`, `bucket` is its name in the map its plugin declares, and `shared` says every environment uses it (`r2Buckets` is empty when no plugin declares a map); a Durable Object's `status` is `present` or `pending` (the first deploy creates it). `secrets.deployKeyHash` is `set` or `verified`, and `deployKeySource` `environment-variable`, `secrets-file`, `generated`, or `null`; a set secret's `source` is `secrets-file` or `prompt`; `versionId` and `deployed` are `null` unless an existing Worker took a secret write. `readBackFailed` is `true` when that write was made and the read after it failed, which also leaves both `null` and adds a warning. `workersDev.action` is `enabled` or `verified`. `customDomain` is `null` without a custom site origin, else `{ hostname, zoneName, action }` with `action` `attached` or `verified`. `origin.action` is `recorded` or `unchanged`. `files` holds each file written, `created` or `updated`. Steps as `env create`'s. Never the API token, a deploy key, a hash, or a secret value. It reads `json`, so it never prompts under `--json` |
| `secrets set`, `secrets rotate` | What `setWorkerSecret()` resolved: `{ environment, worker, name, action, source, versionId, deployed }`. `action` is `added` or `replaced` (always `replaced` for `rotate`); `source` is `stdin`, `prompt`, or `dotenv`; `versionId` is the Worker's newest version after the write, and `deployed` whether it serves it. Both are `null` when the write was made and the read after it failed. Never the value. They read `json`, so they never prompt under `--json`. Exit 22 (`WorkerVersionNotDeployedError`) carries `{ worker, latestVersionId, servedVersionIds }` |
| `deploy-key rotate` | What `rotateDeployKey()` resolved: `{ environment, worker, action, versionId, deployed, readBackFailed, savedTo, files: [ { path, action } ], environmentVariableSet }`. `action` is `replaced`, or `added` when the Worker had no `DEPLOY_KEY_HASH`. `versionId` and `deployed` are `null` when the hash was set and the read after it failed (`readBackFailed`). `savedTo` is `.kixx/secrets.json`. `environmentVariableSet` is whether `KIXX_DEPLOY_KEY` is set, and so still holds the old key. Never the key or its hash, under `--json` too |
| `release assign` | What `runRollback()` resolved, and `warning`: `{ environment, origin, buildId, releaseId, previousReleaseId, assignmentId, sourceRevision, codeFingerprint, unchanged, warning }`. `sourceRevision` is the commit the write sent, the one the Release was last live with on the build, and `codeFingerprint` the build's own. `unchanged` is `true` when the build already served the Release: nothing was written, and `sourceRevision`, `codeFingerprint`, and `warning` are `null`. Otherwise `warning` is the text that git is now ahead of the site. Never the deploy key. Its refusals carry `{ buildId }`, or `{ releaseId, buildId }` from the build write, as `../usage-docs/kixx-dev/release.md` lists |
| `admin migrations` | Without `--run`: `{ environment, origin, migrations: [ { id, owner, description, status, stats, batchCount, startedBy, startedAt, completedAt, error } ] }`, each migration with the attributes the server sent, in id order; `status` is `pending`, `running`, `failed`, or `applied`, and the fields after it are `null` before the first real batch. With `--run`: `{ environment, origin, migration: { id, status }, batch: { dryRun, done, cursor, stats } }`. `status` is the ledger's after the batch, or `dry-run`; `cursor` is what the next dry-run batch takes, `null` when `done`, and never the cursor the server stores for a real run. Never the deploy key. Exits 25 to 27 carry `{ id }`, and 26 also `conflict` (`already-applied`, `cursor`, or `concurrency`), 27 also the ledger's `status` and `error`, each `null` when not known |
| `admin jobs` | The list: `{ environment, origin, jobs: [ … ], cursor }`, each job its resource's `id` and the attributes the server sent, newest first; `cursor` is `null` on the last page. With `--show` or `--retry`: `{ environment, origin, job }`. With `--schedules`: `{ environment, origin, schedules: [ { name, cron, nextRunAt, lastEnqueuedAt, lastJobId } ] }`. Never the deploy key. Exits 33 and 34 carry `{ id }` |
| `media upload` | What `uploadMedia()` resolved, unchanged: `{ environment, origin, uploaded: [ { file, path, contentType, size, created } ] }`, in the order given. `file` is the path as given to `--file`, `path` the `/media/…` path, and `created` is `false` when the site already had the file. `MediaRejectedError` carries the same shape as the failure envelope's `data`, with `rejected: [ { file, status, code, detail } ]`; `code` and `detail` are `null` when the answer held none |

**Signal failure only by throwing.** A command never picks an exit code and never returns one. Throw `UsageError` (from `lib/usage-error.js`) for anything the user can fix by changing arguments, settings, or the outside world. Any other error is treated as a defect. See `docs/error-handling.md`.

**Write human text to `output`.** Never write to `process.stdout` directly: under `--json` the runner hands the command `stderr` as its `output` and `stdout`, so stdout holds only the envelope. Pass human-readable text through `wrapText()` from `lib/text-wrap.js` so it wraps at 80 columns. The returned data is never printed without `--json`, so print what a person needs to see.

A long-running command (`dev`, `local start`) resolves once, when it stops. Until then stdout is silent under `--json`, and its log lines and the app's output go to stderr.


The `--json` Envelope
---------------------

With `--json`, stdout holds exactly one line: one JSON object and a newline.

Success:

```json
{"ok":true,"command":"local list","data":{"instances":[]}}
```

Failure:

```json
{"ok":false,"command":"local create","error":{"code":"UsageError","exitCode":2,"message":"Missing required argument <name>. Run \"kixx-dev local create --help\" for usage."}}
```

| Field | Value |
|---|---|
| `ok` | `true` or `false`. |
| `command` | The registered command name, or `null` when none resolved: top-level help, a group's help, `--version`, or an unknown command. |
| `data` | Always present when `ok` is `true`: what the command returned, or `{}`. Present when `ok` is `false` only when the command threw a `UsageError` whose `data` is a plain object: a failed content check carries the same report a passing one returns. No other error's `data` is copied. |
| `error.code` | Present when `ok` is `false`. A stable name: an exit-code table name, the `code` of a `UsageError` subclass (such as `UnsupportedServerError`), or `ValidationError`, `OperationalError`, or `ContentProblems` from the project's own Kixx code. |
| `error.exitCode` | The process exit code. |
| `error.message` | The message a person would read. |
| `error.problems` | For `ValidationError`: `[ { "message", "source" } ]`, one entry per problem. For `ContentCheckFailed` and `ContentProblems`: the content compiler's problems, each as the compiler made it, `{ "code", "message", "filepath" }` with an optional `page` and the fields of its code. The two shapes differ; read `error.code` first. |
| `error.pathname` | Only for `ContentProblems`: the page that was asked for, or `null`. An error code may add fields of its own like these. |

To return data beside a failure, throw a `UsageError` subclass with a `data` property holding a plain, JSON-serializable object. Never put a secret in it.

Under `--json`, everything a command writes for a person goes to stderr. A usage error prints nothing to stderr, because its message is in the envelope. An unexpected error (exit 1) also prints its stack to stderr.

### Help and version as data

`kixx-dev --version --json`:

```json
{"ok":true,"command":null,"data":{"version":"7.0.0-alpha.0"}}
```

`kixx-dev --help --json` returns `data` as `{ version, commands, exitCodes }`. Each entry of `commands` is `{ name, description, available }`, and `exitCodes` is the table below as `{ code, name, meaning }` rows.

`kixx-dev <group> --help --json` returns `{ group, description, commands }`.

`kixx-dev <command> --help --json` returns:

```json
{
    "name": "local create",
    "available": true,
    "description": "Create a throwaway local instance of the app: ...",
    "usage": "kixx-dev local create [options] <name> [directory]",
    "positionals": [
        { "name": "name", "description": "Instance name: ...", "required": true },
        { "name": "directory", "description": "A directory in the project; ...", "required": false }
    ],
    "options": [
        { "name": "target", "short": "t", "type": "string", "multiple": false, "default": null, "description": "..." }
    ],
    "requiredConfig": [],
    "requiredSecrets": [],
    "requiresProject": true
}
```

`requiresProject` is `true` for a command that declares `requiresProject` or `requiresTooling`, and only then is `directory` in `positionals`. `short` and `default` are `null` when the option declares none. The text help is rendered from this same data (`lib/render-help.js`).


Exit Codes
----------

Each number means one thing for every command. The table lives in `lib/exit-codes.js`, and `test/lib/exit-codes.test.js` fails when this copy differs from it.

| Code | Name | Meaning |
|---|---|---|
| 0 | `Success` | The command finished. |
| 1 | `UnexpectedError` | An unexpected error: a defect, printed with its stack. |
| 2 | `UsageError` | A mistake the user can fix. The message is printed with no stack. |
| 3 | `ProjectNotFound` | The command needs a Kixx project and was not run inside one. |
| 3 | `UnsupportedProjectVersion` | This kixx-dev does not support the project's Kixx version. |
| 4 | `CommandNotAvailable` | The command is not available in this version of kixx-dev. |
| 10 | `ContentCheckFailed` | The content check found problems. |
| 11 | `DirectoryNotEmpty` | The directory to create a project in already holds files. |
| 12 | `GitNotReady` | git is not installed, or has no commit identity. |
| 13 | `InstallFailed` | The project was written and committed, but installing its dev dependencies failed. |
| 14 | `PushFailed` | The project was written and committed, but pushing it to the repository failed. |
| 15 | `WorkingTreeDirty` | The working tree differs from the commit: uncommitted, untracked, or git-ignored files would be published. |
| 16 | `CommitNotPushed` | The commit is not on the environment's branch on origin. |
| 17 | `LiveCommitNotContained` | The commit does not contain the commit of the environment's live Release. |
| 18 | `CodeFingerprintMismatch` | The commit's code differs from the build's code. |
| 19 | `BuildCodeUnknown` | The build has no code recorded. |
| 20 | `BuildCodeMismatch` | The build id already names other code. |
| 21 | `BuildNotFound` | The build has no Release assigned yet. |
| 22 | `WorkerVersionNotDeployed` | The Worker's newest version is not the one it serves, so a secret change would put that version live. |
| 23 | `BundleFailed` | The Worker's modules can't be bundled. |
| 24 | `DeployIncomplete` | The code was deployed, but its content was not assigned: pages answer 503 until the deploy is run again. |
| 25 | `MigrationNotFound` | The environment's app declares no migration with that id. |
| 26 | `MigrationConflict` | The migration's ledger refused the batch: it is already applied, its stored cursor is invalid, or another run advanced it first. |
| 27 | `MigrationFailed` | A batch of the migration failed on the server. After a real batch, the ledger records it as failed. |
| 28 | `KixxVersionMismatch` | This kixx-dev and the project's Kixx are different versions, so it can't install a plugin in the project. |
| 29 | `PluginNotInstallable` | The project's own Kixx refused the plugin: the installation with it added is not valid. |
| 30 | `PluginInUse` | Another installed plugin depends on the plugin, so it can't be removed. |
| 31 | `PluginFilesEdited` | The plugin's files differ from kixx.lock.json, so removing it needs --force. |
| 32 | `MediaRejected` | The site refused one or more files as media: too large, or not an allowed image type. |
| 33 | `JobNotFound` | The environment's queue holds no job with that id. |
| 34 | `JobConflict` | The job can't be retried: it is not failed, or an active job holds its key or its schedule. |

Codes 10 and up are for named refusals, which later commands add as rows of this table. Every code stays below 126, where shells' own codes start.

An unknown command, a group with no command name, a bad flag, a missing positional, a directory that does not exist, and a missing required setting all exit 2.

The runner maps a thrown error to a row in this order (`describeError()` in `lib/exit-codes.js`):

1. An error whose `code` is a name in the table gets that row. `CommandNotAvailableError`, `ProjectNotFoundError`, and `UnsupportedProjectVersionError` are `UsageError` subclasses that each declare a `static code` equal to their row's name. An error whose `code` is `ContentCheckFailed` also gets `error.problems`, copied from its `problems`. Text mode prints only its message: the command has printed its report.
2. Any other `UsageError`, subclasses included, exits 2. `error.code` is the error's own `code`, which is its class name.
3. An error named `OperationalError` whose `code` is `ContentProblems` exits 2 as `ContentProblems`, with `error.problems` copied from its `problems` and `error.pathname` from its `pathname`. The project's Kixx throws it when a page or base template it was asked to render has content problems. Text mode prints the message, then the problems grouped by file (`lib/content/format-problems.js`).
4. An error named `ValidationError` or `OperationalError` exits 2 with its message alone. These come from the project's own Kixx code and describe a problem the developer can fix: `kixx-dev generate` with an invalid manifest ends here. They are matched by `name`, never with `instanceof`, because the class comes from the project's copy of Kixx. The message of a manifest `ValidationError` already lists every problem, so text mode prints nothing more; `--json` also carries them as `error.problems`.
5. Everything else exits 1 as `UnexpectedError`.

To add a code: add a row to `EXIT_CODES` and to the table above, and give the error class a `static code` equal to the row's name.


Placeholders
------------

A placeholder reserves the name of a command that is not built yet. `createPlaceholderCommand(description)` in `lib/placeholder-command.js` returns a class with `available = false`. Register it in `commands/index.js` straight from the factory; it has no module of its own:

```js
import createPlaceholderCommand from '../lib/placeholder-command.js';

export default Object.freeze({
    'admin invite': createPlaceholderCommand('Invite an admin, with the deploy key'),
});
```

- Help lists it under a second heading, "Not available in this version:", after the commands that work. A group's help splits the same way, and a heading with nothing under it is left out.
- `kixx-dev admin invite --help` exits 0 and says "Not available in this version of kixx-dev." Its `--help --json` has `"available": false`.
- Running it exits 4 with `error.code` `CommandNotAvailable`, whatever arguments it is given. The runner does not parse a placeholder's arguments, because its real options don't exist yet, and loads no settings for it.

The runner constructs a placeholder with `commandName` so its message can name the command. To build the command, replace the factory call with an import of the real module, and change its line in `test/commands/tree.test.js`.

Text a command prints never names a placeholder as the next step.


Adding a Command
----------------

1. Create `commands/<name>.js`, or `commands/<group>/<name>.js`, default-exporting the class. Declare `requiresProject` if it runs inside a project, or `requiresTooling` if it calls the project's Kixx code.
2. Import the class in `commands/index.js` and add it to the map under its name. For a new group, add the group to `groups`.
3. Add its name to the tree in `test/commands/tree.test.js`, or change its line there when it replaces a placeholder.
4. Write its test in `test/commands/`, at the mirrored path. Construct the class with a captured `output` and fakes; assert on what it returns, writes, and throws.

Then verify, from the repository root:

```
node devkit/kixx-dev.js --help                    # the command lists
node devkit/kixx-dev.js <command> --help
node devkit/kixx-dev.js <command> --help --json
node devkit/kixx-dev.js <command>                 # the real thing
node devkit/kixx-dev.js <command> --json; echo $?
node devkit/run-tests.js devkit/test/commands
node devkit/run-linter.js devkit
```

Shared logic belongs in `lib/`, not in a command module. A command should read as the wiring between parsed arguments, loaded settings, and a library call.

Modules under `devkit/` never import from outside `devkit/` (the package is published stand-alone). At run time the only way out is the tooling loader. The one exception in tests is `test/conformance/`, which may read the repository's core.

When you try a command by hand, pass a project directory, such as one built with `node tools/build-project.js tmp/core-only`. This repository's root holds `kixx/plugin.json`, so from inside the repository, outside a built project, `kixx-dev` finds the repository root as the project. Never run a command that writes project files there: `kixx-dev generate` would write five generated files at the repository root, and `kixx-dev env create` edits the project it finds. `kixx-dev add` and `kixx-dev remove` refuse there only because the root has no `kixx.lock.json`.
