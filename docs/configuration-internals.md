# Configuration Internals

How the framework loads configuration, how the config templates are
rendered, and how to add a new setting. For where a value belongs and what
each setting means, read `../usage-docs/kixx-app/configuration.md` first.

## Parsing: `parseJsonc`

`kixx/config/parse-jsonc.js` (`parseJsonc`) is the framework's own JSONC
parser. It has no dependencies and runs on every platform. It supports JSON
plus `//` and `/* */` comments and trailing commas, not JSON5 extensions like
unquoted keys or single-quoted strings.

## Loading a config: `readConfig`

`kixx/config/read-config.js` turns a source config and a selected
environment name into the frozen runtime config the application uses. The
two server modules call it. On Node.js, in the build step of
`startNodeServer()`
(`kixx/adapters/node/server/lib/build-node-application.js`):

```js
import { readConfig } from '../../../../config/read-config.js';
import { readSourceConfigFile } from './node-environment.js';

const sourceConfig = readSourceConfigFile(path.join(baseDirectory, 'node-config.jsonc'), readFile);
const config = readConfig(sourceConfig, environment, {
    resolveFilepath,
    defaults: registry.configDefaults,
});
```

On Node.js, `readSourceConfigFile` reads the file and parses it with
`parseJsonc`. The Cloudflare Worker has no filesystem, so its entry point
imports `cloudflare-config.generated.js`, which `kixx-dev deploy` writes
before it bundles the Worker, and hands it to `createWorker()`
(`kixx/adapters/cloudflare/server/lib/cloudflare-worker.js`).

It throws if `config.environments` is not a plain object, or if
`environment` does not match a key in it. The returned object is deep-frozen
and reshapes the source: the selected section becomes `config.env`, the
environment name becomes `config.environment`, and everything else at the
top level (like `name`) passes through unchanged. Application code reads
settings from `config.env`, never by re-selecting from `config.environments`.

**Defaults.** `options.defaults` is laid under the selected section:
`config.env` is `deepMerge({}, defaults ?? {}, environments[environment])`
(`kixx/utils/deep-merge.js`). Plain objects merge key by key. An array or any
other value in the project's config replaces the default whole. So
`config.env` is always a merged copy, never the source object.

The defaults come from the manifests: core's `kixx/plugin.json` and each
installed plugin's `plugin.json` declare them per target under
`config.defaults`. The generator writes each target's merged defaults into
its registry as `configDefaults`, and the server module passes them here. A
module reads the merged value and keeps no fallback of its own. See
`plugins/README.md`.

In runtimes with a filesystem, `resolveFilepath` is attached to the frozen
config and turns config-relative store paths into real paths.
`createResolveFilepath` in
`kixx/adapters/node/server/lib/node-environment.js` builds it: it joins a
config path's POSIX-style segments against `DATA_DIRECTORY` when set, or
against the project directory otherwise.

**What boot needs (CORE-2).** A Node.js config needs only `name` and a
section for the selected environment.

- Core's manifest gives the Node.js target two store defaults:
  `KEY_VALUE_STORE.path` is `data/key-value-store.sqlite` and
  `CONTENT_STORE.rootDirectory` is `data/content-store`. Both go through
  `resolveFilepath`, so they land under `DATA_DIRECTORY` when it is set and
  under the project directory otherwise. The two store plugins still assert
  the merged value and keep no fallback of their own.
- `bootApplication()` passes `config.env.LOGGER?.level` to the `Logger`. A
  missing block or level gives INFO. An invalid level name still throws.
- A missing or empty `BUILD_ID` is not a boot failure.
  `ContentAddressableStore#openSnapshot()` throws the expected
  `OperationalError` with code `BuildNotServable` (503) without asking the
  store for a build, and logs `build cannot serve content` once. Supplied
  content (the development working tree) is served before the build id is
  read. The check is in the platform-neutral store, so every platform
  behaves alike.

## Environment merging

`kixx/adapters/node/server/lib/node-environment.js` (`readEnvironment`,
backed by `kixx/config/merge-environment-sources.js`) merges the dotenv file,
its `.secrets` sibling, and the process environment, rejecting duplicate
keys. The process environment is an argument (`processEnv`, default
`process.env`), so a test passes its own. `readEnvironment` does not check
secrets.

## Declared secrets

Core, each plugin, and the app declare the secrets they read in their
manifests (`plugins/README.md`). A secret's `required` is `true` (the
default), `false`, or `"outsideDevelopment"`. Core declares one,
`DEPLOY_KEY_HASH`, as `"outsideDevelopment"`. The generator writes the names
into each registry as `secrets` (`{ required, optional,
requiredOutsideDevelopment }`) and into `example.env.secrets`, which is
generated and never edited. There, `# @optional` marks the next entry
optional and `# @required-outside-development` marks it required outside
development; an entry with no directive is required.

`bootApplication()` (`kixx/context/boot-application.js`) checks them on every
platform, before it builds anything:
`assertDeclaredSecrets(env, secrets, { environment: config.environment })` in
`kixx/config/secrets-manifest.js` throws one `OperationalError` naming every
missing secret. A `required` name is missing when it is not a non-empty
string in the environment. A `requiredOutsideDevelopment` name is checked the
same way unless the environment is `development`. It never prints a value. On
Node.js the environment is the merged one above; on Cloudflare it is the
Worker's bindings, checked when the module loads.

`parseSecretsManifest()` in the same module parses `example.env.secrets` into
the same three lists. `compareSecretNames()` compares them with a
deployment's live names for a given environment. No server module reads that
file.

## Config templates

`node-config.jsonc` and `cloudflare-config.jsonc` can be rendered from
templates in `reference-app/`. This is v6 material: `test/config-templates.test.js`
rendered them, and so did a v6 build tool that has been deleted. Nothing
renders them today, and no devkit command uses them. The project skeleton
(`devkit/templates/project/`) holds plain config files instead.

| File | Purpose |
| --- | --- |
| `node-config.jsonc.template` | Renders `node-config.jsonc`. |
| `node-config-test-context.json` | Context that reproduces today's `node-config.jsonc`. |
| `cloudflare-config.jsonc.template` | Renders `cloudflare-config.jsonc`. |
| `cloudflare-config-test-context.json` | Context that reproduces today's `cloudflare-config.jsonc`. |

The unit test renders each template with its example context and asserts
the parsed output equals the live `.jsonc` file.

Templates hard-code framework-owned values: section structure, binding names,
Durable Object class names, resource `type` values, and explanatory comments.
The context supplies every app or environment choice.

### Rendering

```javascript
import * as templating from './kixx/vendor/templating/mod.js';

const helpers = new Map(templating.helpers);
helpers.set('json', json);

const tokens = templating.tokenize(null, filename, source);
const tree = templating.buildSyntaxTree(null, tokens);
const render = templating.createRenderFunction(null, helpers, tree);
const jsonc = render(context, new Map());
```

Copy `templating.helpers`; never mutate the shared Map. The empty partials Map
is required.

### The `json` helper

The caller must register it. `{{ json value }}` writes every value.

- Signature `(context, options, value)`.
- Returns `JSON.stringify(value)`: compact, one line.
- Throws an `Error` when `value` is `undefined` or `JSON.stringify` does not
  return a string (functions, symbols). The engine wraps it in a
  `LineSyntaxError` naming the helper, file, and line; inside `#each`, that
  error is on the outer error's `cause` chain.

`{{ }}` HTML-escapes `& < > "`, which corrupts JSON. `{{{ }}}` cannot quote
strings or render arrays.

### Context rules

- **Path parity.** A context value sits at the same path it renders to, with
  the same section and key names: `environments.production.LOGGER.level`
  renders to `environments.production.LOGGER.level`.
- **Required by default.** Every key the template renders unconditionally is
  required, even where the runtime has a fallback. A missing value fails the
  render.
- **Optional keys** are only those marked optional below. An absent, `null`,
  `false`, or empty-array value omits the key; some render a commented hint
  instead.
- **Framework-owned keys never appear in the context.**
- **Order.** `environments` and bucket iteration follow `Object.keys` order.
- **Every section is required in every environment.**

### Node.js context

Paths are below `environments.<envName>` unless marked root.

| Context path | Required | Notes |
| --- | --- | --- |
| `name` | yes | Root. App name. |
| `environments` | yes | Root. Keyed by environment name, in output order. |
| `LOGGER.level` | yes | |
| `HYPERVIEW.useTemplateCache`, `usePageCache`, `allowJsonResponse`, `pageCacheReadTtlSeconds`, `pageCacheExpirationSeconds` | yes | |
| `SECRET_ENCRYPTION.PBKDF2_ITERATIONS` | yes | v6 only. Nothing reads it: the admin plugin's `ADMIN.passwordHashing.iterations` replaced it, with a default in its manifest. |
| `RATE_LIMIT.<KEY>.maxFailures`, `windowSeconds`, `cooldownSeconds` | yes | `<KEY>` is each of `ADMIN_LOGIN`, `ADMIN_SIGNUP`, `ADMIN_INVITE`; the key names are framework-owned. v6 only, and read by nothing: the admin plugin's `ADMIN.rateLimits` replaced it, with a default in its manifest. |
| `DOCUMENT_STORE.path`, `KEY_VALUE_STORE.path` | yes | Both now have defaults in their manifests (core's, and the doc-store plugin's `data/document-store.sqlite`), so a project's config needn't name them. |
| `JOB_QUEUE.enabled`, `path`, `pollIntervalSeconds`, `concurrency`, `drainTimeoutSeconds`, `retention.completedMaxAgeDays`, `retention.failedMaxAgeDays` | yes | The job-queue plugin's manifest has a default for each, so a project's config needn't name them. |
| `OBJECT_STORE.path` | yes | The object-store plugin's manifest defaults it to `data/object-store`. |
| `OBJECT_STORE.buckets` | yes | Keyed by bucket name; each value rendered whole: `{}`, or `{ "path": ... }` for a bucket with a directory of its own. The plugin's manifest defaults `files` to `{}` and `media` to `{ "path": "data/media" }`. |
| `MEDIA.maxUploadBytes`, `MEDIA.allowedTypes` | optional | The object-store plugin's manifest has a default for each. |
| `FILES.maxUploadBytes`, `FILES.bucket` | optional | The object-store plugin's manifest has a default for each. |
| `CONTENT_STORE.rootDirectory` | yes | Every environment, `development` included. |
| `CONTENT_STORE.workingTree` | optional | Leave it out. In `development` the server renders the working tree by default; `true` outside `development` fails boot (core's `content-addressable-store/plugin.js`). |

### Cloudflare context

Paths are below `environments.<envName>` unless marked root.

| Context path | Required | Notes |
| --- | --- | --- |
| `name` | yes | Root. App name. |
| `environments` | yes | Root. Keyed by environment name, in output order. |
| `WORKER.name`, `WORKER.logpush` | yes | |
| `WORKER.tags`, `WORKER.tail_consumers` | optional | Arrays. When absent or empty, renders a commented hint. |
| `WORKER.observability.enabled`, `head_sampling_rate`, `redact_query_string`, `logs.enabled`, `logs.invocation_logs`, `logs.persist`, `logs.head_sampling_rate`, `traces.enabled`, `traces.persist`, `traces.head_sampling_rate` | yes | |
| `WORKER.subdomain.enabled`, `WORKER.subdomain.previews_enabled` | yes | |
| `WORKER_VERSION.compatibility_date`, `compatibility_flags` | yes | Flags is an array, rendered whole. |
| `WORKER_VERSION.cache_options.enabled`, `cache_options.cross_version_cache` | yes | |
| `WORKER_VERSION.limits` | optional | Rendered whole. When absent, renders a commented `limits` hint. |
| `WORKER_VERSION.placement` | optional | Rendered whole. |
| `LOGGER.level` | yes | |
| `HYPERVIEW.*`, `SECRET_ENCRYPTION.*`, `RATE_LIMIT.*` | yes | Same as Node.js. |
| `DOCUMENT_STORE.databaseName` | yes | `type` `"d1"` and `bindingName` `"DOCUMENT_STORE"` are framework-owned. The doc-store plugin's manifest defaults `bindingName` to `"DOCUMENT_STORE"` and declares the block as its D1 database. |
| `DOCUMENT_STORE.databaseId` | optional | When absent, renders a hint to fill in the ID. The block is the doc-store plugin's, `{ bindingName, databaseName, databaseId }`. |
| `KEY_VALUE_STORE.namespaceName` | yes | `type` `"kv_namespace"` and `bindingName` `"KEY_VALUE_STORE"` are framework-owned. |
| `KEY_VALUE_STORE.namespaceId` | optional | As `databaseId`. |
| `OBJECT_STORE.buckets.<bucketKey>.bucketName`, `.bindingName` | yes | `type` `"r2_bucket"` is framework-owned. The object-store plugin's manifest defaults the binding names of `files` (`FILES_BUCKET`) and `media` (`MEDIA_BUCKET`); a bucket the app adds names its own. |
| `MEDIA.*` | optional | Same as Node.js. |
| `FILES.*` | optional | Same as Node.js. |
| `JOB_QUEUE.enabled`, `concurrency`, `softDeadlineSeconds`, `retention.completedMaxAgeDays`, `retention.failedMaxAgeDays` | yes | The job-queue plugin's manifest has a default for each, declares the class `JobQueueStore`, and defaults `durableObject.bindingName` to `"JOB_QUEUE_DURABLE_OBJECT"`. |
| `CONTENT_STORE.blobReadCacheTtlSeconds`, `indexCacheTtlSeconds`, `kvNamespaceName` | yes | `kvBindingName` `"CA_STORE_KV_STORE"`, `durableObjectBindingName` `"CA_STORE_DURABLE_OBJECT"`, `durableObjectClassName` `"ContentAddressableIndexStore"` are framework-owned. |
| `CONTENT_STORE.kvNamespaceId` | optional | As `databaseId`. |

### Output notes

- Arrays and objects rendered whole are compact, single-line JSON.
- Generated files omit value-specific comments such as `// 1 hour`.
- Comments that applied to one environment in hand-edited files are generic
  framework comments rendered in every environment.

## Adding a new setting

Follow "Adding a new setting" in the usage configuration doc. For a
per-environment setting, also add the key to the matching `.jsonc.template`,
its example context, and the [Config templates](#config-templates) tables,
or `config-templates.test.js` fails.
