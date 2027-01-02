# Plugins

A plugin is a directory, `plugins/<name>/`, that holds a manifest (`plugin.json`) and the modules the manifest names. The manifest is static data: tooling reads it without running any project code. From the installed manifests a generator writes the registries that wire plugins into a project, so adding or removing a plugin never edits an entry point.

Core is described the same way, by `kixx/plugin.json`. An app describes its own secrets in `app/app.json`.

Plugins are first-party only. Nothing is discovered or loaded at runtime: every registry is a list of static imports.

Paths in this guide are from a project's root. In this repository core is `kixx/`, as it is in a project.

## Plugin Layout

```
plugins/visits/
├── plugin.json                     the manifest
├── plugin.js                       platform-neutral lifecycle module
├── routes.js                       a routes module
├── mod.js                          classes and helpers other code may import
├── lib/                            platform-neutral implementation
├── adapters/node/plugin.js         Node.js lifecycle module
├── adapters/node/lib/              Node.js implementation
├── adapters/cloudflare/plugin.js   Cloudflare lifecycle module
├── adapters/cloudflare/lib/        Cloudflare implementation, Durable Object classes
└── pages/, templates/, static-assets/
```

Only `plugin.json` is required, and it must sit directly in the plugin's directory. Every other file is found through the manifest; the names above are the convention. A directory under `plugins/` with no `plugin.json` is not a plugin and is ignored. `plugins/studio/` is such a directory today: it holds the workspace engine and gets its manifest when Studio is wired in (see `plugins/studio/README.md`).

Code outside `adapters/` imports no `node:*` or `cloudflare:*` module and no adapter.

**Import another plugin only through its `mod.js`.** A plugin that has classes or helpers for other code to import puts them behind one entry module, `plugins/<name>/mod.js`, which imports nothing platform-specific. `app/app.js` imports `../plugins/<name>/mod.js`, and another plugin's `plugin.js` imports `../<name>/mod.js`. Everything else in a plugin is internal and may move between versions. Services are still reached with `context.getService()`. Nothing enforces the rule; it is what keeps an upgrade from breaking your imports. doc-store's `plugins/doc-store/mod.js` is the example.

## The Manifest

`plugin.json` is strict JSON. An unknown key is an error.

```json
{
    "name": "visits",
    "version": "7.0.0-alpha.0",
    "core": "7.0.0",
    "description": "Counts visits.",
    "dependencies": [ "admin" ],
    "services": [ "Visits" ],
    "lifecycle": [ "./plugin.js" ],
    "adapters": {
        "node": { "lifecycle": [ "./adapters/node/plugin.js" ] },
        "cloudflare": { "lifecycle": [ "./adapters/cloudflare/plugin.js" ] }
    },
    "config": {
        "keys": [ "VISITS" ],
        "defaults": {
            "all": { "VISITS": { "greeting": "hello" } },
            "node": { "VISITS": { "store": "sqlite" } },
            "cloudflare": {
                "VISITS": {
                    "kvNamespace": { "bindingName": "VISITS_KV" },
                    "database": { "bindingName": "VISITS_DATABASE" },
                    "durableObject": { "bindingName": "VISITS_DURABLE_OBJECT" }
                }
            }
        }
    },
    "secrets": [
        { "name": "VISITS_SIGNING_SECRET", "required": true, "description": "Signs visit tokens." }
    ],
    "cloudflare": {
        "kvNamespaces": [ { "config": "VISITS.kvNamespace" } ],
        "d1Databases": [ { "config": "VISITS.database" } ],
        "durableObjects": [
            {
                "className": "VisitsStore",
                "module": "./adapters/cloudflare/lib/visits-store.js",
                "config": "VISITS.durableObject"
            }
        ]
    },
    "routes": [
        { "module": "./routes.js", "mount": "/visits", "name": "visits" }
    ],
    "content": {
        "pagesDirectory": "./pages",
        "templatesDirectory": "./templates",
        "staticAssetsDirectory": "./static-assets"
    },
    "templateHelpers": [ "visitCount" ],
    "migrations": [
        { "id": "2026-12-17-create-visits-table", "module": "./migrations/2026-12-17-create-visits-table.js" }
    ],
    "jobs": [
        { "name": "count-visits", "module": "./jobs/count-visits.js" }
    ],
    "permissions": [
        { "role": "developer", "grants": [ { "action": "*", "resource": "urn:visits:counts" } ] }
    ],
    "adminPanel": {
        "routes": [ { "module": "./panel-routes.js", "mount": "/visits", "name": "visits" } ],
        "navigation": [
            { "group": "content", "label": "Visits", "description": "How many visits there were.", "path": "/visits" }
        ]
    },
    "whenInstalled": {
        "admin": {
            "content": { "pagesDirectory": "./admin-pages" }
        }
    }
}
```

`name`, `version`, `core`, and `description` are required. Every other key is optional.

| Key | Rule |
|---|---|
| `name` | Lowercase letters, digits, and hyphens, starting with a letter. Equals the directory name. `kixx` and `app` are reserved. |
| `version` | `1.2.3`, with an optional prerelease tag (`1.2.3-alpha.0`). |
| `core` | `1.2.3`: the oldest core version the plugin works with. The plugin is compatible with that version and every later one of the same major version. |
| `description` | One line. |
| `dependencies` | Names of plugins that must be installed. A dependency's lifecycle modules run before this plugin's. |
| `services` | The names the plugin registers with `registerService()`, the same on every target. Letters, digits, and dots. |
| `lifecycle` | Module paths of platform-neutral lifecycle modules, in the order they run. |
| `adapters` | Only `node` and `cloudflare`. Each holds `lifecycle`: module paths of that target's lifecycle modules, run after the top-level list. |
| `config.keys` | The top-level sections of the environment config the plugin owns, such as `VISITS`. Uppercase letters, digits, and underscores. |
| `config.defaults` | Only `all`, `node`, and `cloudflare`. Each is an object whose top-level keys are all in `config.keys`. See "Config". |
| `secrets` | Objects with `name`, `description` (one line), and `required`: `true` (the default), `false`, or `"outsideDevelopment"`. `BUILD_ID`, `ENVIRONMENT`, and `BRANCH` are reserved: the deploy sets them, so none is a secret name. See "Secrets". |
| `cloudflare.kvNamespaces` | Objects with only `config`: a config path. See "Cloudflare Resources". |
| `cloudflare.d1Databases` | Objects with only `config`: a config path. See "Cloudflare Resources". |
| `cloudflare.r2Buckets` | Objects with `configMap` (a config path that names a map of blocks) and, optionally, `shared` (names from that map). See "Cloudflare Resources". |
| `cloudflare.durableObjects` | Objects with `className`, `module` (a module path), and `config` (a config path). |
| `routes` | Objects with `module` (a module path) and, to mount it, `mount` and `name`. `mount` starts with `/`. `name` is lowercase letters, digits, and hyphens. Give both or neither. See "Routes". |
| `content` | `pagesDirectory`, `templatesDirectory`, and `staticAssetsDirectory`: at least one, each a directory path. Recorded in the registries as `contentRoots`, which the content compiler reads. See "Content". |
| `templateHelpers` | The names of the template helpers the plugin registers with `registerTemplateHelper()`. Letters, digits, and underscores, not starting with a digit. See "Template Helpers". |
| `migrations` | Objects with only `id` and `module` (a module path). See "Migrations". |
| `jobs` | Objects with only `name` and `module` (a module path). See "Jobs". |
| `permissions` | Objects with only `role` and `grants`. A role appears once, and `grants` is a non-empty list of objects with only `action` and `resource`. See "Permissions". |
| `adminPanel` | `navigation`, `routes`, and, in the plugin that hosts the panel, `shell`. See "Admin Panel". |
| `whenInstalled` | An object keyed by another plugin's name. Each value holds `lifecycle`, `routes`, or `content`, at least one, under the rules above. See "Contributing Only When Another Plugin Is Installed". |

Three kinds of path appear:

- **A module path** is relative to the manifest's directory, starts with `./`, ends in `.js`, and can't leave the directory: `./adapters/node/plugin.js`.
- **A directory path** is the same without a file name: `./pages`.
- **A config path** names a block in the environment config: a key from `config.keys`, then property names joined by dots (`VISITS.kvNamespace`). One manifest uses each config path once, across KV namespaces, D1 databases, R2 buckets, and Durable Objects, and no other resource's path may sit inside a `configMap`, or a `configMap` inside another resource's path.

**Core's manifest** (`kixx/plugin.json`) uses the same keys, with three differences. It has no `core`, `dependencies`, `adminPanel`, or `whenInstalled`. Each of its adapters must also name `loggerWriter` and `serverRequest`: a module path whose default export is the class. A plugin's manifest can't hold either.

**The app manifest** (`app/app.json`) holds only `secrets`, `templateHelpers`, `migrations`, `jobs`, `permissions`, and `adminPanel` (without `shell`). Its module paths are relative to `app/`. A project without the file declares none.

**Across manifests**, the generator rejects: a dependency that isn't installed, a dependency cycle, a plugin whose `core` is newer than core or of another major version, and a service, config key, secret, Durable Object class, route mount, route name, migration id, or job name declared twice. It also rejects a plugin's top-level route mounted under another plugin's admin panel. It reports every such problem in one error.

The validator is `validatePluginManifest()` in `kixx/tooling/plugin-manifest.js`. A new manifest key goes into the validator, the resolver (`kixx/tooling/resolve-installation.js`), and this guide in one change.

## Lifecycle Modules

A lifecycle module exports up to five functions. Each is optional.

```js
// Construct services and register them. Never call context.getService() here:
// other modules may not be registered yet.
export function register(context) { }

// Wire dependencies between registered services. getService() is safe here.
export function initialize(context) { }

// Begin long-running work, such as a job loop. Call
// options.onUnexpectedError(error) for an error the work can't recover from.
export async function start(context, options) { }

// End that work. Must be safe when start() never ran, failed, or is still pending.
export async function stop(context) { }

// Cloudflare only. Do what must happen once in each isolate.
export async function wake(context) { }
```

`context` is the `ApplicationContext`, except in `wake()`. `app/app.js` may export the same five.

**Order.** Core's modules run first, then each plugin's, then the app's. A plugin runs after every plugin it depends on; ties are broken by name. Within one manifest: `lifecycle`, then lifecycle modules contributed through `whenInstalled`, then `adapters.<target>.lifecycle`.

**Boot** is the same on every platform (`bootApplication()` in `kixx/context/boot-application.js`): check the declared secrets, call `register()` on every module, then `initialize()` on every module. Because every `register()` runs before any `initialize()`, `initialize()` may ask for any service.

**`start()` and `stop()` run on Node.js and Deno only.**

- `start()` runs once the server is listening, in lifecycle order. A `start()` that throws shuts the server down with exit code 1. So does an error passed to `onUnexpectedError`. Once a shutdown begins, no further `start()` runs.
- `stop()` runs as soon as a shutdown begins, in reverse order, while the server lets the requests in flight finish. A `stop()` that throws is logged and the rest still run. It runs whether or not `start()` did, and must finish within the server's 10-second shutdown timeout, which covers the requests too.
- **A service must keep working after `stop()`, until its `close()`.** A request in flight may still use it.
- A Cloudflare Worker calls neither. It has no process lifetime: an isolate starts and ends without notice.

A service that holds a resource (a database handle) gets a `close()` method. `ApplicationContext#close()` calls it at shutdown, once every `stop()` and every request is done.

**`wake()` runs on Cloudflare only.** It is for work each isolate must do once without delaying anyone, such as calling a Durable Object so that it sets its first alarm.

- It runs after the isolate's first request, once the response is built, whether or not the request succeeded. It runs through `waitUntil()`, so it never delays the response, and the platform stops it 30 seconds after the response.
- `context` is a background context: a `RequestContext` over that request's `env`, with every service and collection, and with no request id and no user.
- A `wake()` that resolves never runs again in that isolate. One that throws, or that the platform cut off, is tried again by a later request, at most once a minute. A failure is logged with the module's name and affects no other module.
- Every due hook runs at the same time, in no promised order.
- **It must be safe to run many times.** There are many isolates, and each one runs it.
- **It needs a request.** An isolate that gets none never runs it: not one that only runs a Durable Object's alarm, and none at all on a site with no visitors. A deploy doesn't run it either.
- Node.js and Deno never call it. Use `start()` there.

Code that needs a context outside a request, on any platform, gets one from `ApplicationContext#createBackgroundContext(env, { logger })`. `logger` defaults to the application's.

## Generated Files

The generator reads `kixx/plugin.json`, each `plugins/<name>/plugin.json`, and `app/app.json`, and writes five files at the project root:

| File | Holds |
|---|---|
| `node-registry.generated.js` | For Node.js and Deno: `LoggerWriter`, `ServerRequest`, `plugins`, `configDefaults`, `secrets`, `contentRoots`, `templateHelpers`, `migrations`, `jobs`, `permissions`, `adminPanel`. |
| `cloudflare-registry.generated.js` | The same exports for Cloudflare. It imports no Durable Object class. |
| `cloudflare-durable-objects.generated.js` | One export per Durable Object class. Only Cloudflare can load it. |
| `routes.generated.js` | `pluginRoutes`: every route the plugins contribute. For both targets. |
| `example.env.secrets` | Every declared secret, with its owner and description. |

A target registry's exports:

- `LoggerWriter`, `ServerRequest`: core's classes for the target.
- `plugins`: a `Map` of lifecycle modules in the order they run, keyed `<owner>:<module path>` (`visits:./plugin.js`).
- `configDefaults`: the config defaults for the target.
- `secrets`: `{ required, optional, requiredOutsideDevelopment }`, each a sorted list of names.
- `contentRoots`: where plugin content lives, as paths from the project root.
- `templateHelpers`: every declared template helper name, sorted, each once.
- `migrations`: every declared migration, sorted by id, as `{ owner, id, module }`, where `owner` is `kixx`, a plugin's name, or `app`, and `module` is the migration module itself. The entry point passes the list to boot, and the `ApplicationContext` exposes it, frozen, as `context.migrations`.
- `jobs`: every declared background job, sorted by name, as `{ owner, name, module }`. It reaches `context.jobs` the same way.
- `permissions`: every grant a manifest adds to a role, as `{ owner, role, grants }`: core's, then each plugin's in lifecycle order, then the app's. It reaches `context.permissions` the same way, deeply frozen.
- `adminPanel`: `{ navigation }`, every navigation item a manifest adds to the admin panel, each with its `owner`. It reaches `context.adminPanel` the same way, deeply frozen. Panel routes are in `routes.generated.js`.

Rules:

- **Commit them.** A fresh clone boots with no generate step, and a plugin change shows up as a diff.
- **Never edit one.** Change a manifest and regenerate.
- **A test catches drift.** `test/fixtures/project.test.js` fails while the fixture's committed files differ from what the generator writes. A project has the same test, `test/generated-files.test.js`, from the skeleton: it renders with the project's own `kixx/tooling/mod.js` and fails, naming the file, when a generated file is missing or differs.
- **Generated JavaScript is not linted.** Each file turns lint off for itself with `/* eslint-disable */`.

A project regenerates with the CLI, from anywhere inside it:

```
kixx-dev generate
```

It loads the generator from the project's own `kixx/`, so the files match the Kixx version the project runs. The drift test's failure message names this command.

In this repository, the fixture's core lives outside it, so regenerate with the tool instead:

```
node tools/generate-registries.js <project-directory> [--core <path>]
```

`--core` is where core lives, relative to the project (default `kixx`). The only project here is the test fixture:

```
node tools/generate-registries.js test/fixtures/project --core ../../../kixx
```

The generator is `writeProjectFiles()` in `kixx/tooling/mod.js`. It is pure: it reads and writes through the file-system port in `kixx/tooling/project-file-system-interface.js`, which `kixx/adapters/node/tooling/lib/project-file-system.js` implements.

## Routes

A routes module's default export is an array of route specifications:

```js
export default [
    {
        pattern: '/visits/:id',
        name: 'visit',
        targets: [ { name: 'show', methods: [ 'GET' ], requestHandlers: [ showVisit ] } ],
    },
];
```

With a `mount` in the manifest, the routes are nested under it: each pattern is appended to the mount path, and each name becomes `<mount name>/<name>`. A mounted module may instead export an object, to put middleware and error handlers on the mount itself:

```js
export default {
    inboundMiddleware: [ requireSignIn ],
    outboundMiddleware: [],
    errorHandlers: [],
    routes: [
        // The mount path itself, with or without a trailing slash.
        { pattern: '{/}', name: 'home', targets: [ /* ... */ ] },
    ],
};
```

A child pattern of `/` matches `<mount>/` only. Use `{/}` for the mount path itself.

`routes.generated.js` exports every plugin's routes as one list, `pluginRoutes`. Core's routes come first: core mounts the Publishing API at `/publishing-api/v1`, behind the deploy key (see `usage-docs/kixx-app/publishing-api.md`), so no plugin may use that mount or the name `publishing-api`. Then come the plugins, in lifecycle order; within a plugin, the manifest's own routes, then the routes it contributes through `whenInstalled`, then, in the plugin that hosts the admin panel, the panel with every panel route nested in it (see "Admin Panel"). The project decides where the list goes, in its own `virtual-hosts.js`:

```js
import { pluginRoutes } from './routes.generated.js';

export default [
    {
        name: 'my-site',
        hostname: 'localhost',
        routes: [ ...myRoutes, ...pluginRoutes, catchAllRoute ],
    },
];
```

The first matching route wins, so the project's own routes go first and its catch-all last.

## Config

A plugin owns the config sections it lists in `config.keys`, and gives them defaults per target:

- `config.defaults.all` applies to every target.
- `config.defaults.node` and `config.defaults.cloudflare` are laid over `all` for that target.
- The project's config (`node-config.jsonc`, `cloudflare-config.jsonc`) is laid over the result.

Objects merge key by key. An array or any other value replaces the default whole.

So a project's config holds only what has no default, or what it wants to change. The manifest is the single source of a default: a lifecycle module reads the merged value from `context.config.env` and asserts it, with a message naming the config path. It keeps no fallback of its own.

Core's Node.js defaults are the example: `KEY_VALUE_STORE.path` is `data/key-value-store.sqlite` and `CONTENT_STORE.rootDirectory` is `data/content-store`. A lifecycle module resolves such a path with `context.config.resolveFilepath()`, which puts it under `DATA_DIRECTORY` when that is set and under the project root otherwise.

A project's config needs no `LOGGER` block: a missing block or level logs at INFO. And a server with no `BUILD_ID` still boots; it answers page requests with 503 `BuildNotServable` until it is deployed with one.

## Secrets

Declare every secret the code reads: a plugin in its manifest, an app in `app/app.json`.

```json
{
    "secrets": [
        { "name": "SUPPORT_TOKEN", "required": false, "description": "Lets support staff sign in." }
    ]
}
```

`required` takes one of three values:

- `true`, the default: every environment must provide it.
- `false`: an environment may omit it.
- `"outsideDevelopment"`: every environment except `development` must provide it. Use it for a secret that guards something development leaves open.

Boot checks the declared secrets on every platform, before anything is built. Each required name, and outside `development` each `"outsideDevelopment"` name, must be a non-empty string in the environment. If any is missing, boot fails with one error naming all of them, and never a value:

```
Missing required environment secrets: A_SECRET, B_SECRET. Every declared secret is listed in example.env.secrets.
```

An optional secret may be absent. Read a secret with `context.getEnvString(name)`. Never log one.

Core declares one secret: `DEPLOY_KEY_HASH`, the SHA-256 of the deploy key, required outside development.

`example.env.secrets` is generated from the declarations. It is the template for `.env.<environment>.secrets`, and the list of secret names every deployment must provide. A comment line reading exactly `# @optional` marks the next entry optional, and one reading exactly `# @required-outside-development` marks it required outside development. Only comment lines may come between a directive and its entry, so a description may not be exactly either directive.

## Content

A plugin ships content by naming up to three directories under `content`:

```json
"content": {
    "pagesDirectory": "./pages",
    "templatesDirectory": "./templates",
    "staticAssetsDirectory": "./static-assets"
}
```

Each is laid out like the project's own directory of that kind: pages are directories with a `page.json`, `templates/` holds `partials/` and `base/`, and static assets are published under their paths. There is no plugin `public/` directory.

The content compiler compiles the project's content and every installed plugin's into one Release. The reference is `kixx/content-compiler/README.md`.

- **The namespaces are shared.** A plugin's pages, global partials, base templates, and static assets merge with the project's. So a plugin's template may include a global partial the project supplies, and a project's template may include a plugin's.
- **A collision fails the compile.** Two owners can't supply the same page pathname, global partial id, base template id, or static asset path. The project comes first, then the plugins in installation order. The first owner keeps the path, and each later one is a problem that names both files: `page-collision`, `partial-collision`, `base-template-collision`, or `static-asset-collision`.
- **Name things to stay out of the way.** No prefix is reserved for a plugin. Put a plugin's partials and assets under a directory named for it (`templates/partials/visits/total.html`, `static-assets/visits/visits.css`), and give its base templates and pages names a project is unlikely to pick.
- **Every template is checked.** A plugin's templates must compile, call only declared helpers, and reference only partials that exist, like the project's. See "Template Helpers".
- **A global partial or base template may reference only global partials.** A reference in one to a partial that only pages supply is a problem.
- **A stylesheet's `@import` stays inside the plugin's own static assets directory.**
- **A `whenInstalled` block's `content` is one more content root** for the same plugin, compiled only when the named plugin is installed.

The generated registries export the directories as `contentRoots`, as paths from the project root. `listPluginContentRoots()` in `kixx/tooling/mod.js` gives a tool the same list, and `compileProjectContent()` passes it to the compiler.

## Template Helpers

List every template helper your code registers under `templateHelpers`: in `plugin.json` for a plugin, in `app/app.json` for the app. Core lists its own in `kixx/plugin.json`.

```json
"templateHelpers": [ "visitCount" ]
```

```javascript
export function initialize(context) {
    context.getService('HyperviewService').registerTemplateHelper('visitCount', visitCount);
}
```

The list exists because the content compiler's checks compile every template without running any app code. They can't see what is registered, so they read what is declared: a template that calls a helper, with arguments, that no manifest declares is an `unregistered-helper` problem, and the content doesn't compile into a Release.

- **Boot warns, and never fails.** After the app's `initialize()`, Hyperview compares the declared names with the registered ones. It logs one warning for helpers registered but not declared, and one for helpers declared but not registered.
- **Several manifests may declare one name.** Registering a helper replaces an earlier one of the same name, so a plugin or the app may replace a core helper and declare it too.
- **Not in a `whenInstalled` block.** A helper a `whenInstalled` lifecycle module registers goes in the plugin's top-level list.
- **Known limit.** A helper used with no arguments (`{{visitCount}}`) reads as a data lookup, so the checks can't tell a mistyped name from a missing value.

## Migrations

A plugin lists its migrations under `migrations` in `plugin.json`, and the app lists its own in `app/app.json`:

```json
"migrations": [
    { "id": "2026-12-17-create-visits-table", "module": "./migrations/2026-12-17-create-visits-table.js" }
]
```

- **The id** is a date, then lowercase words joined by hyphens: `2026-12-17-create-visits-table`. Migrations are listed in id order, so the date orders them across plugins and the app.
- **Ids are unique** across the whole project. The generator rejects an id declared twice, in one manifest or in two.
- **The module** is a module path, relative to the manifest's directory (`app/` for the app).
- **Not in a `whenInstalled` block.**

Core runs no migration. It only carries the declared list from the manifests, through the generated registries, to `context.migrations`.

The doc-store plugin runs them, so a plugin that declares migrations depends on doc-store. A migration module exports `description`, a string for operators, and `migrate(context, { cursor, dryRun })`, which runs one bounded batch and resolves `{ done, cursor, stats }`. Nothing runs a migration at startup or deploy: an operator runs each one, one batch per request, through the deploy-key endpoints doc-store mounts at `/admin-api/v1/migrations`, and its `Migration` ledger records the progress. A table-creating migration is an ordinary one that sends idempotent `CREATE … IF NOT EXISTS` statements in one `DocStoreDatabase` `batch()`. The contract, dry runs, and an example are in `plugins/doc-store/docs/migrations.md`.

## Jobs

A plugin lists its background jobs under `jobs` in `plugin.json`, and the app lists its own in `app/app.json`:

```json
"jobs": [
    { "name": "count-visits", "module": "./jobs/count-visits.js" }
]
```

**Only the job-queue plugin runs jobs. In a project without it, declared jobs, schedules included, never run, and nothing reports it: no error and no warning.** To run an app's jobs, install the plugin with `kixx-dev add job-queue`. A plugin whose jobs must run lists `job-queue` in its `dependencies`.

- **The name** is lowercase words joined by hyphens: `count-visits`. It is unique across the whole project. The generator rejects a name declared twice, in one manifest or in two.
- **The module** is a module path, relative to the manifest's directory (`app/` for the app).
- **Not in a `whenInstalled` block.**

A job module's exports:

| Export | Rule |
|---|---|
| `description` | Required. A string that tells operators what the job does. |
| `handler(context, job)` | Required. Does the work. It may be async. |
| `maxAttempts` | Optional. How many times a failing job is tried. |
| `timeoutSeconds` | Optional. How long one attempt may take. |
| `schedule` | Optional. `{ cron }`: runs the job on a five-field cron expression, in UTC. |

```js
// plugins/visits/jobs/count-visits.js
export const description = 'Counts yesterday\'s visits.';

export const schedule = { cron: '0 3 * * *' };

export async function handler(context, job) { }
```

The module may export nothing else, so a mistyped setting is never silently ignored.

Core runs no job and reads no job module. It only carries the declared list from the manifests, through the generated registries, to `context.jobs`. The job-queue plugin checks each module's exports at boot. Handlers, enqueueing, schedules, and retries are in `plugins/job-queue/docs/jobs.md`.

## Permissions

A plugin adds grants to roles under `permissions` in `plugin.json`, and the app adds its own in `app/app.json`:

```json
"permissions": [
    {
        "role": "developer",
        "grants": [
            { "action": "*", "resource": "urn:visits:counts" },
            { "action": [ "list", "view" ], "resource": "urn:visits:reports" }
        ]
    }
]
```

**Only the admin plugin reads grants. In a project without it they are carried and unused, and nothing reports it.**

- **`role`** is a role's id: lowercase letters, digits, and hyphens, starting with a letter. One manifest names a role once. Any number of manifests may add to the same role.
- **`grants`** is a non-empty list. `action` is a non-empty string, or a non-empty list of them. `resource` is a non-empty string. A grant holds nothing else: it only allows, so there is no `effect`.
- **Not in a `whenInstalled` block.**

Core checks this shape and carries the list, through the generated registries, to `context.permissions`. It doesn't know what a role is, and evaluates nothing.

## Admin Panel

One installed plugin can host an admin panel: a mount with its own sign-in check, error handling, and navigation. In a project with the admin plugin, that is the admin plugin, at `/admin`. Any other plugin, and the app in `app/app.json`, adds pages and links to it under `adminPanel`:

```json
"adminPanel": {
    "routes": [
        { "module": "./panel-routes.js", "mount": "/visits", "name": "visits" }
    ],
    "navigation": [
        {
            "group": "content",
            "label": "Visits",
            "description": "How many visits there were.",
            "path": "/visits",
            "permission": { "action": "list", "resource": "urn:visits:counts" }
        }
    ]
}
```

- **`routes`** has the shape of the top-level `routes` key, but a `mount` is relative to the panel: `/visits` is served at `/admin/visits`, and its name becomes `<shell name>/visits`. No two installed manifests use the same panel mount or name.
- **`navigation`** is a list of links. `group` is lowercase letters, digits, and hyphens, and must be one the hosting plugin has. `label` and `description` are one line each. `path` starts with `/`, is relative to the panel, and holds no query or fragment. `permission`, which is optional, is the one `action` and `resource` a user must be granted to see the link. It hides the link only: the route checks the user itself.
- **`shell`** is one `{ module, mount, name }`, all three required, and makes the plugin the host. Only a plugin declares it, and only one installed plugin may.
- **Not in a `whenInstalled` block,** and not in core's manifest.

**How panel routes are nested.** The generator nests every panel route in the shell's mount: the host's own, then every other plugin's in lifecycle order, then the app's, and last the routes the shell module exports. So the shell's middleware and error handlers cover every panel page, and a catch-all in the shell module never hides one. The shell comes after the host's other routes in `pluginRoutes`.

**Without a host, nothing is imported.** A project with no plugin that hosts a panel gets no panel route, and its links are carried and unused. So a panel route module may import the hosting plugin's `mod.js` without listing that plugin in `dependencies`. No other module outside a `whenInstalled` block may.

**A page's content goes in a `whenInstalled` block**, and so does a lifecycle module that needs the host. A template made for the panel doesn't compile without it.

Core checks this shape and carries the links, through the generated registries, to `context.adminPanel.navigation`. The hosting plugin defines the groups and decides who sees a link.

For the admin plugin's panel, `plugins/admin/docs/admin-panel.md` shows a whole page: its route, its template, its styles, and its script.

## Deploy Key

The deploy key authorizes operations: publishing, and any endpoint a plugin adds for migrations, jobs, or recovery. It is `kxdk_` and 64 lowercase hex characters. The server holds only its SHA-256, as `DEPLOY_KEY_HASH`, and a client sends the key as `Authorization: Bearer <key>`. A valid key grants everything behind the check: there are no scopes.

Core exports the check from `kixx/deploy-key/mod.js` (from a plugin, `../../kixx/deploy-key/mod.js`). Put `requireDeployKey` on an operations mount, where it throws 401 (`UnauthenticatedError`, code `DeployKeyRequired`) unless the request carries the key:

```js
import { requireDeployKey } from '../../kixx/deploy-key/mod.js';

export default {
    inboundMiddleware: [ requireDeployKey ],
    routes: [
        { pattern: '/migrations', name: 'migrations', targets: [ { name: 'run', methods: [ 'POST' ], requestHandlers: [ runMigrations ] } ] },
    ],
};
```

- `verifyDeployKey(context, request)` resolves `true` or `false` and never throws for a wrong key or a limited IP. Use it in code that answers its own 401.
- `deployKeyActor(context)` returns `{ type: 'deploy-key', id, name: 'Deploy key' }` for recording who acted. `id` is the first 12 characters of the hash, so rotated keys can be told apart. The middleware doesn't set `context.user`: the deploy key is not a user.
- `generateDeployKey()` resolves a new `{ key, hash }`.

Both checks count each failure (a missing, malformed, or wrong key) per client IP on the `KeyValueStore` service, by `DEPLOY_KEY_FAILURE_LIMIT`: after 20 failures in a 15-minute window, `requireDeployKey` answers that IP's failures with 429 (`TooManyRequestsError`, code `TooManyFailedAttempts`), and the router sets `Retry-After` to the seconds left in the window. The correct key is never counted or limited. Counting is best-effort: a store failure is logged as a warning and the request proceeds. A test that needs the clock builds its own pair with `createDeployKeyAuthentication({ now })`.

In `development` with no `DEPLOY_KEY_HASH` set, the check is open: every request passes, and the actor's `id` is `'development'`. Set a hash in development to enforce it there too. Outside development, boot fails without the hash, and in any environment it fails when the hash isn't 64 lowercase hex characters. The error names the secret, never the value.

## Cloudflare Resources

A manifest declares each Cloudflare resource as a pointer to the config that describes it. A `config` path names one block, which describes one resource. A `configMap` path names a map of blocks, which describes one resource per member:

| Resource | Manifest entry | Config block |
|---|---|---|
| KV namespace | `{ "config": "VISITS.kvNamespace" }` | `{ bindingName, namespaceName, namespaceId }` |
| D1 database | `{ "config": "VISITS.database" }` | `{ bindingName, databaseName, databaseId }` |
| R2 buckets | `{ "configMap": "VISITS.buckets", "shared": [ "media" ] }` | For each bucket: `{ bindingName, bucketName }` |
| Durable Object | `{ "className", "module", "config": "VISITS.durableObject" }` | `{ bindingName }` |

The manifest's Cloudflare defaults give each block its `bindingName`. The project's `cloudflare-config.jsonc` supplies what has no default: the resource's own name and id. An R2 bucket has no id: Cloudflare addresses it by name. A Durable Object's class name and module come from the manifest, and its storage is always SQLite.

Core's own resources follow the same model: `KEY_VALUE_STORE`, `CONTENT_STORE.kvNamespace`, and `CONTENT_STORE.durableObject`.

**R2 buckets.** The members of a `configMap` are the ones in the manifest's Cloudflare defaults, plus any the project's config adds. So a developer adds a bucket of their own by adding a block to the map in `cloudflare-config.jsonc`, with its `bindingName` and `bucketName`, and edits no manifest.

```json
{
    "config": {
        "keys": [ "VISITS" ],
        "defaults": {
            "cloudflare": {
                "VISITS": {
                    "buckets": {
                        "exports": { "bindingName": "VISITS_EXPORTS_BUCKET" },
                        "media": { "bindingName": "VISITS_MEDIA_BUCKET" }
                    }
                }
            }
        }
    },
    "cloudflare": {
        "r2Buckets": [ { "configMap": "VISITS.buckets", "shared": [ "media" ] } ]
    }
}
```

Each environment has a bucket of its own for a member, unless `shared` lists it. A shared member is one bucket for every environment, so it is named after the app and not after an environment's Worker. `shared` may name only members the manifest gives a default (in `config.defaults.all` or `config.defaults.cloudflare`), each once.

**Durable Object classes.** The module's default export is the class. It is a thin shell: it imports `cloudflare:workers`, hands `ctx` and `env` to a plain class that holds the behavior, and delegates each method in one line (see "Thin Shells" in `test/README.md`). `cloudflare-durable-objects.generated.js` exports every declared class by its `className`, and the Cloudflare entry point re-exports that file. No other generated file imports a shell, so the Cloudflare registry loads in a unit test.

Only KV namespaces, D1 databases, R2 buckets, and Durable Object classes can be declared today. `kixx-dev cloudflare provision` creates or finds each KV namespace and D1 database by the name its block records and writes the id back, and `kixx-dev deploy` binds each one to the Worker under its `bindingName`. `provision` also creates each R2 bucket the account lacks, by its `bucketName`, and records nothing, since a bucket has no id; `deploy` binds it.

## Installing and Removing a Plugin

`kixx-dev add <plugin>` installs a first-party plugin into a project, and `kixx-dev remove <plugin>` takes a plugin out. The plugins come from the `kixx-dev` that runs: it carries each one at its own version, and installs them only into a project whose Kixx is that version. The usage pages are `usage-docs/kixx-dev/add.md` and `usage-docs/kixx-dev/remove.md`. A plugin you write yourself needs neither: make its directory and manifest, then run `kixx-dev generate`.

**`add` writes four things**, after it has checked all of them:

1. Each plugin's files, byte for byte, to `plugins/<name>/`. Nothing is copied into the project's own `pages/`, `templates/`, or `static-assets/`.
2. The generated files.
3. In each environment of `cloudflare-config.jsonc`, the name of each KV namespace, D1 database, and R2 bucket the plugins declare (`namespaceName`, `databaseName`, or `bucketName`). Project config receives nothing else: no binding name, no id, and no other value. A project with no `cloudflare-config.jsonc` gets no config change.
4. Each plugin's version, and a digest of each of its files, in `kixx.lock.json`.

Before the first write, the project's own Kixx validates the installation with the new manifests added, so a plugin the project's validator rejects is never copied.

**`remove` deletes the plugin's code and nothing else:** `plugins/<name>/`, then the plugin's part of the generated files and of `kixx.lock.json`. It refuses while another installed plugin names the plugin in `dependencies`, and, unless `--force` is given, while the files in `plugins/<name>/` are not the files the lockfile records. It leaves the plugin's config sections, its stored data, its Cloudflare resources, and its secrets as they are, and lists them.

For a plugin author, that sets these rules:

- **Dependencies are installed first.** `add` installs each plugin in `dependencies` that the project lacks, before the plugin that names it. A dependency `kixx-dev` doesn't carry must be in the project already.
- **The config path decides a resource's name.** `add` and `kixx-dev env create` name a KV namespace or a D1 database `<the environment's Worker name>-<suffix>`, where the suffix is the block's config path in lowercase with a hyphen at each word boundary. For a Worker named `my-site`, `DOCUMENT_STORE` gives `my-site-document-store`, and `VISITS.kvNamespace` gives `my-site-visits-kv-namespace`. Choose the path with the name in mind. An R2 bucket's suffix is its member name alone: `files` in any map gives `my-site-files`. A shared bucket starts with the app's name, the top-level `name` of `cloudflare-config.jsonc`, so it has one name in every environment. The developer may change the name before provisioning.
- **Give every `bindingName` a default** in the manifest's Cloudflare defaults. `add` writes only a resource's name, and provisioning only its id.
- **Give every other config value a default.** `add` writes no value that is not a resource name, so a value with no default stays unset until the developer adds it by hand.
- **A Durable Object class outlives the plugin's code.** Cloudflare refuses an upload that drops a class it has storage for. After `remove`, the developer retires the class for each environment that was deployed with the plugin, by naming it in that environment's `WORKER.deletedDurableObjects`. The next deploy then destroys the class and everything it stored. `remove` prints the entry and never writes it. See "Retiring a Durable Object class" in `usage-docs/kixx-dev/deploy.md`. A class can't be renamed, so choose its name with care.

## Contributing Only When Another Plugin Is Installed

A `whenInstalled` block is merged into the plugin when the named plugin is installed, and leaves no trace when it isn't:

```json
"adminPanel": {
    "routes": [ { "module": "./panel-routes.js", "mount": "/visits", "name": "visits" } ],
    "navigation": [
        { "group": "content", "label": "Visits", "description": "How many visits there were.", "path": "/visits" }
    ]
},
"whenInstalled": {
    "admin": {
        "lifecycle": [ "./admin-plugin.js" ],
        "content": { "pagesDirectory": "./admin-pages" }
    }
}
```

Here the block holds the content of a page in the admin panel. The page's route and link are under `adminPanel`, which needs no block: the generator leaves panel routes out of a project with no panel (see "Admin Panel"). A block may also hold `routes`, for a route outside the panel. The generator rejects one mounted under the panel's path: it would be outside its sign-in check.

The block's lifecycle modules and routes are added after the plugin's own, and its `content` is one more content root. It is not a dependency: the plugin works without the other one. "Installed" means a directory under `plugins/` with a `plugin.json`.

To keep that true:

- **Nothing outside the block may import the other plugin,** but for a panel route module, which may import the plugin that hosts the panel. A module the manifest names elsewhere, or `mod.js`, loads in every project, and an import of a plugin that isn't there fails the boot. `test/kixx/import-hygiene.test.js` checks it for the plugins in this repository.
- **Give the feature its own public entry**, beside `mod.js`, for the same reason.
- **Register in `initialize()` whatever needs the other plugin's services.** A `whenInstalled` name doesn't order lifecycle modules as a dependency does, so the other plugin's `register()` may run after yours.
- **The block holds no config key and no Cloudflare resource.** Declare those at the top level. They exist whether or not the other plugin is installed.

The object-store plugin is the example: Files, in `files-plugin.js`, `files-routes.js`, and `files-mod.js`, is there only with doc-store.

## Entry Points

An entry point is a thin shell. It names no plugin and no service, so installing a plugin never changes it.

```js
// node-server.js
import { startNodeServer } from './kixx/adapters/node/server/lib/node-server.js';
import * as registry from './node-registry.generated.js';
import virtualHosts from './virtual-hosts.js';
import * as app from './app/app.js';

await startNodeServer({ registry, virtualHosts, app, baseDirectory: import.meta.dirname });
```

```js
// cloudflare-server.js
import { env } from 'cloudflare:workers';
import { createWorker } from './kixx/adapters/cloudflare/server/lib/cloudflare-worker.js';
import sourceConfig from './cloudflare-config.generated.js';
import * as registry from './cloudflare-registry.generated.js';
import virtualHosts from './virtual-hosts.js';
import * as app from './app/app.js';

export * from './cloudflare-durable-objects.generated.js';

export default createWorker({ env, sourceConfig, registry, virtualHosts, app });
```

Those are all the imports each may have. `cloudflare-config.generated.js` is written by a deploy and is not committed.

The server logic lives in the two core modules, which take every platform service as an argument and are unit tested:

- `startNodeServer()` parses the command line, reads the dotenv files and `node-config.jsonc`, boots, listens, runs the `start()` hooks, and shuts down on SIGTERM (drain) or SIGINT (at once). A drain lets each request in flight finish, answers it with `Connection: close`, and exits as soon as the last response is written and every `stop()` hook is done; a 10-second timer forces the exit.
- `buildNodeApplication()` (`kixx/adapters/node/server/lib/build-node-application.js`) is the first half of `startNodeServer()`: everything up to and including the boot and, in development, installing the working tree's content. It takes the arguments and the process environment from its caller, opens no port, calls neither `start()` nor `stop()`, and registers no signal handler. `startNodeServer()` calls it and then listens. A command line tool calls it to use a booted application in its own process without serving it, then calls `stop()` and `appContext.close()` itself.
- `createWorker()` boots when the module loads and returns `{ fetch }`. It builds each request's context from that request's environment, and runs the `wake()` hooks after the isolate's first request.

Unit tests never import an entry point. `test/fixtures/project/` holds a small project whose registries the unit suite boots on both targets.

## Ports and Adapters

Plugins and core run one application codebase on every platform through ports and adapters. **Application code never names a platform.** It asks for a capability by name and gets whatever implements it on the current runtime:

```js
// Identical on Node.js and Cloudflare Workers.
const cache = context.getService('KeyValueStore');
```

### The Three Roles

- **Ports** (`*-interface.js`) are contracts: JSDoc-only modules with no executable code. They live beside the component that consumes them, because the consumer owns the contract. `kixx/key-value-store/key-value-store-interface.js` is one. A plugin's port sits the same way: `plugins/studio/lib/workspace-storage-interface.js` is the workspace engine's storage, implemented on Node.js and Deno by `plugins/studio/adapters/node/lib/workspace-storage.js` over `node:sqlite`, and on Cloudflare by a SQLite Durable Object's own `ctx.storage`, with no adapter code.
- **Adapters** (`adapters/<platform>/…/lib/*.js`) implement one port against one platform, tagged `@implements`. `kixx/adapters/cloudflare/key-value-store/` implements the key/value port over Cloudflare KV; `kixx/adapters/node/key-value-store/` over SQLite. Neither knows the other exists.
- **Composition roots** are the generated registries. A target's registry is the only place that chooses which adapters are real. An entry point imports the registry for its platform.

Outside `adapters/`, no module imports an adapter. Adapters are reached only through a registry or an entry point.

**`LoggerWriter` and `ServerRequest` skip the lifecycle.** They have no lifecycle module; core's manifest names their modules and the registry exports the classes.

- The **logger writer** is needed to build the `Logger`, which is needed to build the `ApplicationContext`. It exists before any service is registered.
- The **server request** is built per request from the native request, so it's a value, not a long-lived service.

Everything with a process lifetime goes through a lifecycle module.

**`ServerRequest` adapters extend `kixx/http-router/base-server-request.js`.** The `Headers`/`URL` half of the contract is the same everywhere and lives in the base class. An adapter supplies only `id`, `ip`, `method` (uppercase), `url`, `headers`, and a body delegate. Never re-implement an inherited member: fix the base class so every platform gets the fix.

### Where Platform Differences Live

Adapters for one port differ mainly in *when* they resolve their backing resource. Every read and write method takes `context` first, whether or not an adapter needs it, to allow for this.

**Node.js resolves at registration, from config.** Paths are fixed for the process, so `register()` resolves them once and asserts loudly if config is missing:

```js
export function register(context) {
    const { config, logger } = context;
    const storeConfig = config?.env?.KEY_VALUE_STORE;
    assertNonEmptyString(
        storeConfig?.path,
        'node-key-value-store plugin requires context.config.env.KEY_VALUE_STORE.path',
    );
    // (resolveFilepath assertions omitted)
    const storePath = config.resolveFilepath(storeConfig.path);

    context.registerService('KeyValueStore', new KeyValueStore({
        logger,
        path: storePath,
        sqliteOptions: storeConfig.sqliteOptions ?? {},
    }));
}
```

**Cloudflare resolves per request, from bindings.** A binding may differ from the module-level `env` captured at startup, so the module registers an unconfigured store, and the adapter reads its binding off `context.env` on every call:

```js
export function register(context) {
    context.registerService('KeyValueStore', new KeyValueStore());
}
```

That is why `createRequestContext(env, request)` takes the environment as an argument. The Worker passes the per-request environment from `fetch()`; the Node.js server passes the `env` it merged at startup.

### Writing a Contract

Interface files are the most important documents here.

- **Define the portable floor, not the union.** A contract is the intersection of what every current and plausible backing store can honor. `KeyValueStoreInterface` is scoped to memcached, redis, and Cloudflare KV so no method becomes unimplementable later. Its `delete()` resolves `undefined`, not a boolean, because Cloudflare KV can't report whether the key existed. A Node adapter could; it must not, or callers stop being portable.
- **Promise the weakest guarantee any adapter keeps.** The key/value port promises no read-after-write consistency, because Cloudflare KV is eventually consistent. Node callers get more in practice and must not rely on it.
- **Surface platform limits; don't hide them.** The Cloudflare KV adapter rejects TTLs under 60 seconds and keys over 512 bytes instead of clamping. A hidden limit turns a loud, immediate failure into a production surprise on one runtime. An adapter may enforce its store's limits; it may not fake capabilities.
- **Keep signatures uniform.** Node adapters accept `context` for interface compatibility even though they resolved their path at registration.

### Adding a New Port

1. Write the contract as `<name>-interface.js`, beside its consumer. Document the logical model, invariants, the context pass-through rule, construction requirements, and *why* each capability is or isn't included. Add `@see` links to the adapters once they exist.
2. Implement one adapter per platform: `adapters/<platform>/<name>/lib/<name>.js`, tagged `@implements`.
3. Add `adapters/<platform>/<name>/plugin.js` exporting `register()`, plus `initialize()` only if it consumes other services.
4. In the manifest, list each lifecycle module under `adapters.<platform>.lifecycle`, the service under `services`, its config section under `config.keys` with defaults per target, and any Cloudflare resource. Then regenerate.
5. Assert the config in `register()` with a message naming the exact config path.
6. If it holds a resource that must be released (a database handle), give it `close()`.
7. Give the port a conformance suite, and run it against every adapter (see "Shared Conformance Suites" in `test/README.md`).

Don't add a port for something the app can do portably. A port needs a real platform difference.

### Adding a New Platform

A new target needs:

1. An adapter per port, plus logger-writer and server-request adapters. Start the server request from the base class and interface, not a copy of a sibling adapter.
2. A core server module under `kixx/adapters/<platform>/server/`, and an entry point that is a thin shell over it.
3. A target in the manifest schema (`adapters.<platform>` and `config.defaults.<platform>`), and a registry for it from the generator.
4. A `<platform>-config.jsonc` config file.

Nothing in `app/`, `templates/`, or `pages/` should change. If a platform forces a change in `app/`, a port is missing or a contract promised more than the portable floor.
