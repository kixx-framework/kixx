# Configuration

How a Kixx App is configured on Node.js and Cloudflare. Paths are relative to
the app directory (the one holding `node-server.js` and
`cloudflare-config.jsonc`).

## The one question that decides where a value goes

> Does the value change **per deploy**, or only **per environment**?

An **environment** (`development`, `local`, `production`, ...) is a class of
deploy that shares behavior. A **deploy** is one specific running instance —
one Node.js process, one Cloudflare Worker version. Two deploys of the same
environment share configuration but not environment variables.

- Per-environment values are **configuration**: `node-config.jsonc` or
  `cloudflare-config.jsonc`, under the `environments` map.
- Per-deploy values are **environment variables**: dotenv files (Node.js) or
  Cloudflare bindings, split again by secrecy (see below).

There is no third place. A value that seems to need both is a sign it should
be split into a config default and a per-deploy override, not a reason to
duplicate it.

## Configuration files

`node-config.jsonc` and `cloudflare-config.jsonc` are JSONC files: JSON plus
`//` and `/* */` comments and trailing commas. JSON5 extensions such as
unquoted keys or single-quoted strings are not supported. Keeping them as
data rather than JavaScript lets tooling read them without executing code.

```jsonc
{
    "name": "my-app",
    "environments": {
        "development": { /* ... */ },
        "production": { /* ... */ },
    },
}
```

Values must be literals, so durations are written out in seconds with a
comment (`"pageCacheReadTtlSeconds": 3600, // 1 hour`) instead of as
arithmetic.

Top-level settings like `name` are rare. Everything else lives under
`environments`, keyed by environment name: every store, cache, logger, and
rate-limit setting that environment's deploys share — for example
`LOGGER.level`, `HYPERVIEW.useTemplateCache`, and a plugin's block such as
the doc-store plugin's `DOCUMENT_STORE`.

The two files are independent: an environment name in one has no obligation
to exist in, or match the shape of, the same name in the other.

At startup the app loads only the selected environment's section. An
environment name with no section in the config file fails startup.
[`kixx-dev env create`](../kixx-dev/env.md#kixx-dev-env-create) adds a
section for a new environment to both files, and records the git branch it
deploys.

### Config defaults

Core and each installed plugin supply defaults for the sections they own,
per platform. The selected environment's section is laid over them, so a
config file holds only the values that have no default and the ones you want
to change.

- **Your value wins.** A key you set replaces the default.
- **Objects merge key by key.** Setting `HYPERVIEW.usePageCache` leaves the
  other `HYPERVIEW` defaults in place.
- **Arrays and other values replace the default whole.**

The defaults are in each manifest's `config.defaults` (`kixx/plugin.json`,
`plugins/<name>/plugin.json`). Where a setting below has a default, its
table gives it.

### The smallest config

A Node.js or Deno app boots from a `node-config.jsonc` that holds the app
name and a section for each environment:

```jsonc
{
    "name": "my-app",
    "environments": {
        "development": { "LOGGER": { "level": "DEBUG" } },
        "production": {}
    }
}
```

That is the whole config of an app with no plugins. Nothing else is
needed to boot and serve pages: the store paths have
[defaults](#data_directory-and-store-paths), development needs no
environment variable and no secret, and every other environment needs only
`DEPLOY_KEY_HASH` and a `BUILD_ID`. On Cloudflare, `cloudflare-config.jsonc`
adds the Worker's name and the names and ids of the app's two KV
namespaces; the binding names, the Durable Object class, and the cache
times are defaults.

`LOGGER.level` is `DEBUG`, `INFO`, `WARN`, `ERROR`, or `NONE`. A section
with no `LOGGER` block, or a block with no `level`, logs at `INFO`. A level
that isn't one of those names fails startup.

### Which environment is selected

`ENVIRONMENT` selects the config section to load, so it cannot itself live in
configuration.

- The Node.js server (`node-server.js`) uses `--environment` (`-e`), else
  `NODE_ENV`, defaulting to `development`.
- The Cloudflare Worker reads its `ENVIRONMENT` binding, defaulting to
  `development`. The CLI sets this binding when it builds a Worker version.

## Environment variables

Per-deploy values are environment variables, split by secrecy:

| File | Committed | Holds | Cloudflare use |
| --- | --- | --- | --- |
| `.env.<environment>` | yes | Plain per-deploy keys, such as `TRUST_PROXY`, `PORT`, `DATA_DIRECTORY` | Required build input; every value becomes a plain-text binding |
| `.env.<environment>.secrets` | no | Signing secrets and tokens | Not used; secret values live on the Worker |

The secrecy split follows the git boundary. There is no per-key annotation to
keep in sync, and no way for a value to be classified two ways at once.

`example.env` documents every plain key inline; `example.env.secrets` is the
[secrets manifest](#the-secrets-manifest). Bootstrap a fresh clone with:

```bash
cp example.env.secrets .env.development.secrets
```

Then replace the placeholder values.

### Plain keys

| Key | Meaning |
| --- | --- |
| `TRUST_PROXY` | `true` to trust `X-Forwarded-For` when resolving a client IP. Enable only behind a trusted reverse proxy that sets it; otherwise clients can spoof their IP. |
| `PORT` | Node.js server port; see [below](#nodejs-server-port). |
| `DATA_DIRECTORY` | Node.js only; see [below](#data_directory-and-store-paths). |
| `ENVIRONMENT` | Ignored by the Node.js server, which uses `--environment` or `NODE_ENV`. Set by the CLI on Cloudflare. |
| `BUILD_ID` | Identifies one deploy. Generated by the CLI on Cloudflare; never put it in a dotenv file or declare it as a secret. See [below](#a-server-with-no-build_id). |

### A server with no `BUILD_ID`

Published content is assigned to a build, so a server with no `BUILD_ID`
has no Release to serve. It still starts, on every platform. Each page and
static asset request answers 503 with the error code `BuildNotServable`,
and the server logs `build cannot serve content` once. The Publishing API
keeps answering and reports `runningBuildId: null`.

A development server on Node.js or Deno renders the working tree and needs
no `BUILD_ID`.

### Node.js: merging environment variables

The Node.js server merges three sources, in this order:

1. `.env.<environment>` (or the file named by `--dotenv`)
2. `.env.<environment>.secrets` (the same path with `.secrets` appended)
3. `process.env`

Each file is optional, so dotenv files, `process.env`, or both work. All of
`process.env` is merged; a collision only happens when a dotenv file also
defines the same key.

**A key defined by more than one source aborts startup**, naming the key and
every source that defined it. There is deliberately no precedence rule: a key
with two definitions means one of them is in the wrong place, and resolving
it silently is how a secret ends up bound as plain text.

`--dotenv <path>` names the plain file directly; the secrets file is always
derived by appending `.secrets`, so one flag selects the pair.

### Node.js server port

`node-server.js` listens on `--port` (`-p`), else `PORT`, else `2026`. The
value must be a whole number from 0 to 65535, or startup fails.

```bash
node node-server.js -e production -p 8080
```

### The secrets manifest

Code declares the secrets it reads, and `example.env.secrets` is generated
from those declarations. It lists the secret names a deployment must
provide. It is committed. Never edit it: change a declaration and
regenerate it with `kixx-dev generate`.

- **The app** declares its secrets in `app/app.json`.
- **A plugin** declares its secrets in its manifest,
  `plugins/<name>/plugin.json`. Core does the same in `kixx/plugin.json`;
  it declares `DEPLOY_KEY_HASH`, the SHA-256 of the deploy key.

```json
{
    "secrets": [
        { "name": "API_SIGNING_SECRET", "description": "Signs API tokens." },
        { "name": "SUPPORT_TOKEN", "required": false, "description": "Lets support staff sign in." }
    ]
}
```

A secret is required unless it says `"required": false`, or
`"required": "outsideDevelopment"`, which means every environment except
`development` must provide it. The generated file names each secret's owner
and repeats its description. The value is a placeholder and is ignored. A
comment line reading exactly `# @optional` marks the next entry optional, and
one reading exactly `# @required-outside-development` marks it required
outside development:

```
# @required-outside-development
# Declared by Kixx core.
# SHA-256 of the deploy key, as 64 lowercase hex characters. Only the hash is stored on the server.
DEPLOY_KEY_HASH=replace-me

# Declared by the app.
# Signs API tokens.
API_SIGNING_SECRET=replace-me

# @optional
# Declared by the app.
# Lets support staff sign in.
SUPPORT_TOKEN=replace-me
```

On every platform, startup checks the environment against the declared
secrets: every required name, and outside `development` every name required
outside development, must resolve to a non-empty string, or startup fails
before any store is opened, naming every missing secret at once and never a
value. Optional names are not checked. Two secrets with one name fail
when the file is generated.

Keep code and manifest in sync in this order:

- **Adding a secret:** declare it and run `kixx-dev generate`, set its value
  on each deployment, then deploy the code that reads it.
- **Removing a secret:** deploy the code that stopped reading it, remove the
  declaration and run `kixx-dev generate`, then delete the value from each
  deployment.

On Cloudflare the manifest is also a build input; see
[Worker secrets](#worker-secrets).

### `DATA_DIRECTORY` and store paths

Store paths in `node-config.jsonc` (`KEY_VALUE_STORE.path`,
`CONTENT_STORE.rootDirectory`, and a plugin's, such as `DOCUMENT_STORE.path`)
are relative, written with `/` separators. (The object-store plugin's paths may
also be absolute, and then are used as they are.) They resolve against the app
directory, so `../data/document-store.sqlite` lands in a `data/` directory
beside the app.

Core's two stores, and the stores of the doc-store, object-store, and job-queue plugins,
have default paths, so a config file needn't name them:

| Setting | Default |
| --- | --- |
| `KEY_VALUE_STORE.path` | `data/key-value-store.sqlite` |
| `CONTENT_STORE.rootDirectory` | `data/content-store` |
| `DOCUMENT_STORE.path` (doc-store plugin) | `data/document-store.sqlite` |
| `OBJECT_STORE.path` (object-store plugin) | `data/object-store` |
| `OBJECT_STORE.buckets.media.path` (object-store plugin) | `data/media` |
| `JOB_QUEUE.path` (job-queue plugin) | `data/job-queue.sqlite` |

With no `DATA_DIRECTORY` they live in `data/` inside the app directory;
keep `data/` out of git. Each store creates its directory on first use. Set
either key in an environment's section to put that store somewhere else.

`DATA_DIRECTORY` is an optional, Node.js-only per-deploy value. When set,
those paths resolve against it instead, the defaults included
(`<DATA_DIRECTORY>/data/key-value-store.sqlite`). The `local` environment uses it so a
local instance keeps its own stores instead of sharing the development data.
Leave it unset for every other deployment.

## Job queue settings

`JOB_QUEUE` belongs to the job-queue plugin, so it matters only in a project
that has `plugins/job-queue/` (`kixx-dev add job-queue`). Without the plugin,
declared jobs never run, and nothing reports it. It is a per-environment block
in both config files. Every key has a default, so name only the ones you
change. The app checks them at startup.

| Key | Platform | Meaning |
| --- | --- | --- |
| `enabled` | both | `false` records jobs but never runs them. Default: `true`. |
| `path` | Node | SQLite file. Default: `data/job-queue.sqlite`. |
| `pollIntervalSeconds` | Node | How often the queue looks for new work when it is idle or has a free slot, so a new job can wait up to this long to start. Default: 1. |
| `concurrency` | both | Maximum jobs running at once. Default: 4. |
| `drainTimeoutSeconds` | Node | Longest shutdown waits for running jobs. Default: 8, which is also the most: it must fit inside the server's 10-second shutdown limit. |
| `softDeadlineSeconds` | Cloudflare | Stop claiming new jobs after this long in one alarm invocation, then re-arm. Default: 20. At most 120. |
| `durableObject.bindingName` | Cloudflare | The binding of the `JobQueueStore` Durable Object class. Leave the default, `JOB_QUEUE_DURABLE_OBJECT`. |
| `retention.completedMaxAgeDays`, `retention.failedMaxAgeDays` | both | Age-based purge of finished jobs. Whole numbers of days. Defaults: 7 and 30. Active jobs are never purged. |

On Cloudflare, jobs run inside a Durable Object alarm, and a job must finish
within one alarm invocation. A job's `timeoutSeconds` may be at most 600, on
every platform. The default CPU budget is 30 seconds; for
CPU-heavy jobs raise `WORKER_VERSION.limits.cpu_ms` (maximum 300000). See
`plugins/job-queue/docs/jobs.md` in your project.

## File upload settings

`FILES` is a per-environment block in both config files. It comes with the
object-store plugin, and is used only when the doc-store plugin is installed
too. Both keys have defaults, so leave it out unless you want other values. The
app checks them at startup.

| Key | Default | Meaning |
| --- | --- | --- |
| `maxUploadBytes` | 52428800 (50 MB) | Largest file upload accepted. |
| `bucket` | `files` | Object store bucket for file contents; must name a bucket under `OBJECT_STORE.buckets`. |

These are files of any type, served at `/files/<id>`, which your app can replace
and unpublish; see `plugins/object-store/docs/files.md` in your project. Images
in your pages are [media](media.md), with [settings](media.md#settings) of their
own.

## Page rendering settings

`HYPERVIEW` is a per-environment block in both config files. Every key is
optional; a missing key takes the default.

| Key | Default | Meaning |
| --- | --- | --- |
| `useTemplateCache` | `false` | Reuse compiled templates until their content hash changes. Read once at startup. Shipped: off in `development`, on elsewhere. |
| `usePageCache` | `false` | Cache rendered HTML in the Key/Value Store. Routes and handlers can override it per render. Shipped: off in `development`, on elsewhere. |
| `pageCacheReadTtlSeconds` | 86400 | Edge-cache TTL for page-cache reads (Cloudflare KV `cacheTtl`; Node accepts and ignores it). |
| `pageCacheExpirationSeconds` | 86400 | How long a cached page lives. |
| `allowJsonResponse` | `false` | Serve a page's assembled template context at its URL plus `.json`. Shipped: on in `development` and `local`, off in `production`. |

- **The page cache needs a Key/Value Store.** With `usePageCache` on and no
  Key/Value Store registered, startup fails. A render that turns the page
  cache on for itself fails the same way. With the page cache off, pages
  render with no Key/Value Store at all.
- **Both TTLs must be at least 60** when `usePageCache` is on. The
  Key/Value Store rejects shorter TTLs on every platform.
- **The page-cache key** covers the page's content, the shared partials, the
  static assets, and, by default, the response props, so a page rendered for
  one user is not served to another.
- **Error responses are never cached.** A status of 400 or above skips the
  page cache whatever the config says.
- **Keep `allowJsonResponse` off in production.** It publishes every page's
  full template context, including response props, under a second URL.

## Content store settings

`CONTENT_STORE` names where published pages, templates, and static assets are
stored.

On Node.js (and Deno, which runs the Node.js server):

| Key | Default | Meaning |
| --- | --- | --- |
| `rootDirectory` | `data/content-store` | The published content store's directory, used in every environment, `development` included. Resolved like other [store paths](#data_directory-and-store-paths). |
| `workingTree` | on in `development`, off elsewhere | Render pages and assets from the project's working tree instead of a published Release. Leave it out; set `false` in `development` to try a published Release locally. |

### Working-tree content in development

In the `development` environment a Node.js or Deno server renders straight
from the project's files, with no publish step and no config:

- **What it reads.** `pages/`, `templates/`, `static-assets/`, and `public/`
  in the project root, and the content directories of each installed plugin.
  These names are fixed.
- **It shows what a publish would produce.** The content goes through the
  same compiler a publish uses: stylesheets are bundled, scripts have their
  comments stripped, and assets get their real content hashes.
- **Edits show on the next request.** Each request checks the modified time
  and size of every content file, and the content is compiled again only when
  one changed. No restart is needed.
- **A page with a problem answers 500** with a page that lists its problems.
  The problems are also logged. Other pages keep rendering.
- **The page cache is never used** for working-tree content, whatever
  `HYPERVIEW.usePageCache` says.
- **Publishing still works.** A Release published to a development server is
  stored and assigned in `rootDirectory` as anywhere else, but pages keep
  showing the working tree. Set `workingTree` to `false` to see the Release.
- **`workingTree: true` is refused outside `development`.** Startup fails on
  every platform, with a message that names the key and the environment. So
  does a value that isn't `true` or `false`.
- **Cloudflare has no working-tree mode.** A Worker always renders a
  published Release.

The v6 developer-mode switch and its three source-directory keys
(`pagesDirectory`, `templatesDirectory`, `staticAssetsDirectory`) are removed.
A config that still sets them is not refused; the keys are ignored.

On Cloudflare:

| Key | Default | Meaning |
| --- | --- | --- |
| `blobReadCacheTtlSeconds` | 86400 | Edge-cache TTL for content reads from KV. Values under 60 are raised to 60. Content is addressed by hash, so a long TTL never serves stale content. Shipped: 129600 (36 hours). |
| `indexCacheTtlSeconds` | 10 | How long an isolate reuses a build's resolved content index. A newly assigned Release can take this long to reach every isolate. |
| `kvNamespace.namespaceName`, `kvNamespace.namespaceId` | — | The KV namespace holding content. |
| `kvNamespace.bindingName` | `CA_STORE_KV_STORE` | Framework-owned. Leave the default. |
| `durableObject.bindingName` | `CA_STORE_DURABLE_OBJECT` | The binding of the content index's Durable Object namespace. Framework-owned. Leave the default. |

```jsonc
"CONTENT_STORE": {
    "kvNamespace": {
        "namespaceName": "my-app-content",
        "namespaceId": "<the namespace's id>",
    },
},
```

## Document store settings

`DOCUMENT_STORE` belongs to the doc-store plugin, so it matters only in a
project that has `plugins/doc-store/`. The plugin needs no secret.

On Node.js (and Deno), `path` is the SQLite database file, with the default
`data/document-store.sqlite`, resolved like other
[store paths](#data_directory-and-store-paths). The file is opened on the
first document store operation, not at startup.

On Cloudflare the block names the environment's D1 database:

```jsonc
"DOCUMENT_STORE": {
    "databaseName": "my-app-documents",
    "databaseId": "<the database's id>",
},
```

`bindingName` defaults to `"DOCUMENT_STORE"`. `kixx-dev cloudflare provision`
finds or creates the database by `databaseName` and records its id, and
`kixx-dev deploy` binds it to the Worker; see
[the provision guide](../kixx-dev/cloudflare.md#d1-databases). See
`plugins/doc-store/README.md` in your project for the store itself.

## Object store settings

`OBJECT_STORE` belongs to the object-store plugin, so it matters only in a
project that has `plugins/object-store/`. The plugin needs no secret.
`OBJECT_STORE.buckets` holds one block for each bucket, by name. The plugin
declares two, `files` and `media`; add a block to add a bucket of your own.

On Node.js (and Deno) a bucket is a directory, and a default covers both, so
the config file needs nothing:

| Key | Meaning |
| --- | --- |
| `OBJECT_STORE.path` | The directory that holds every bucket with no `path` of its own. Default: `data/object-store`. |
| `OBJECT_STORE.buckets.<name>.path` | A directory for this one bucket. Default for `media`: `data/media`. |

Both resolve like other [store paths](#data_directory-and-store-paths), except
that an absolute path is used as it is. Nothing is created before the first
operation. An added bucket needs only an empty block: `"reports": {}`.

On Cloudflare a bucket is an R2 bucket:

```jsonc
"OBJECT_STORE": {
    "buckets": {
        "files": { "bucketName": "my-app-files" },
        "media": { "bucketName": "my-app-media" },
        // A bucket of the app's own names its binding too.
        "reports": { "bindingName": "REPORTS_BUCKET", "bucketName": "my-app-reports" },
    },
},
```

`bindingName` defaults to `"FILES_BUCKET"` and `"MEDIA_BUCKET"`.
`kixx-dev add object-store` writes the bucket names it finds missing. Every
environment has the same `media` bucket and a bucket of its own for each other
name. `kixx-dev cloudflare provision` creates the buckets, and `kixx-dev deploy`
binds them to the Worker. See `plugins/object-store/docs/object-store.md` in
your project for the store itself.

## Media settings

`MEDIA` belongs to the object-store plugin too. It limits what can be uploaded
to the `media` bucket. Both keys have defaults, and the app checks them at
startup.

| Key | Meaning |
| --- | --- |
| `maxUploadBytes` | The largest media file accepted, in bytes. Default: 10485760 (10 MB). |
| `allowedTypes` | The image types accepted. Default: `image/jpeg`, `image/png`, `image/webp`, `image/gif`, and `image/avif`. No other type can be added. |

See [Media](media.md), which also says how environments share media.

## Admin settings

`ADMIN` belongs to the admin plugin, so it matters only in a project that has
`plugins/admin/` (`kixx-dev add admin`). It is a per-environment block in both
config files. Every key has a default, so name only the ones you change. The
app checks them at startup: each is a positive whole number.

```jsonc
"ADMIN": {
    "passwordHashing": { "iterations": 50000 },
    "rateLimits": {
        "login": { "maxFailures": 5, "windowSeconds": 900, "cooldownSeconds": 900 },
    },
},
```

See `plugins/admin/README.md` in your project for the plugin itself.

### Admin secrets

| Secret | Required | Meaning |
| --- | --- | --- |
| `CSRF_TOKEN_SIGNING_SECRET` | Outside `development` | Signs the anti-forgery token in every admin form. Use a long random value. Rotating it invalidates every open admin form. |
| `ADMIN_BOOTSTRAP_TOKEN` | No | Works once as an invite for the first administrator. Use a long random value, and remove it once the account exists. See [Bootstrap the first admin](admin-api.md#bootstrap-the-first-admin). |

In `development` an unset `CSRF_TOKEN_SIGNING_SECRET` falls back to a fixed,
public value, and the app logs a warning. That value is refused everywhere
else.

### Admin rate limits

`ADMIN.rateLimits` limits failed sign-ins, failed sign-ups, and guessed
invites by client address. It has one policy for each, with three keys:

- `maxFailures`: failures that lock a client out.
- `windowSeconds`: each failure restarts this window. A count that gets no new
  failure for this long is forgotten.
- `cooldownSeconds`: how long a lockout lasts.

| Policy | Counted by | Counts as a failure | Default |
| --- | --- | --- | --- |
| `login` | Address, and address plus email address | Wrong credentials. Cleared by a sign-in. | 5 in 900 s, 900 s lockout |
| `signup` | Address | A sign-up with an unusable invite or an invalid field. Cleared by a sign-up. | 10 in 900 s, 900 s lockout |
| `invite` | Address | An invite that matches none. An expired, spent, or revoked one doesn't count. Checked on the sign-up page and when it is submitted. | 3 in 900 s, 3600 s lockout |

- **A setting you leave out keeps its default**, so a partial config can't
  turn a limit off.
- **`windowSeconds` and `cooldownSeconds` must be at least 60.** The counts
  are in the Key/Value Store, which refuses a shorter expiry.
- **The client address** needs `TRUST_PROXY` behind a proxy on Node.js and
  Deno; see [Plain keys](#plain-keys). Without it every client shares the
  proxy's address, and its limits.
- **Counting by address and email together** means an attacker can't lock an
  administrator out from the administrator's own address.

### Admin password hashing

`ADMIN.passwordHashing.iterations` is the PBKDF2-HMAC-SHA-512 iteration count
for new password hashes. Default: 50000. Changing it is safe: each stored hash
records its own count, so existing passwords keep working, and only new hashes
use the new one.

## Cloudflare specifics

The Worker does not read dotenv files.
[`kixx-dev deploy`](../kixx-dev/deploy.md) builds each upload from these
files in the app directory:

```text
cloudflare-config.jsonc
cloudflare-server.js
.env.<environment>      (optional)
example.env.secrets
```

[`kixx-dev cloudflare provision`](../kixx-dev/cloudflare.md) creates the
Worker and its resources before the first deploy, and
[`kixx-dev secrets`](../kixx-dev/secrets.md) changes a secret. None of the
three keeps a state file: what they need is in your repository and on
Cloudflare.

### Plain bindings

Every value in `.env.<environment>` becomes a plain-text binding. The file
is optional. The CLI owns three names:

- `BUILD_ID` names the build. `deploy` generates one for each upload, or
  takes it from `--build-id`. Declaring it in the plain file, or as a secret
  name, is an error.
- `ENVIRONMENT` is the environment's name, from `--environment`.
- `BRANCH` is the environment's git branch.

An `ENVIRONMENT` or `BRANCH` line in the plain file is ignored. A name in
the file that is also a KV or Durable Object binding, a declared secret, or
a secret on the Worker is refused.

The CLI's dotenv parser supports `NAME=value`, blank lines, whole-line `#`
comments, and quoted values. It does not expand variables, strip inline
comments, or support multi-line values.

### Worker secrets

[`kixx-dev cloudflare provision`](../kixx-dev/cloudflare.md) sets the
secrets a Worker lacks: `DEPLOY_KEY_HASH`, the hash of the environment's
deploy key, and every required secret in `example.env.secrets`, with values
from the git-ignored `.env.<environment>.secrets` or a masked prompt. It
never changes a secret that is already set and never sets an optional one.
[`kixx-dev secrets set`](../kixx-dev/secrets.md) adds or replaces any
declared secret, and `kixx-dev secrets rotate` replaces one that is set,
with the value from stdin, a masked prompt, or a dotenv file.
`example.env.secrets` is shared by every Cloudflare environment.

Cloudflare puts a secret change live by itself, so a new or changed secret
needs no deploy.

A deploy never sends a secret's value. It reads the names of the secrets on
the Worker and tells Cloudflare to carry each one over to the new version:

- Every required name must be set on the Worker, or the deploy is refused
  before it writes anything. A `# @required-outside-development` name
  counts as required: no Worker environment is `development`.
- An optional (`# @optional`) name is carried over when it is set.
- A secret on the Worker that the manifest doesn't declare is carried over
  too, and the deploy lists it in a note.

The secrets are carried over from the Worker's newest version, so a deploy
and a secret change both go on only when that version is the one being
served. See [exit `22`](../kixx-dev/secrets.md#the-version-check-and-exit-22).
`kixx-dev deploy --allow-downtime` is the one exception, for a Worker that
was rolled back: see
[Recovering a broken Worker](../kixx-dev/deploy.md#recovering-a-broken-worker).

### Worker and resource configuration

`cloudflare-config.jsonc` also carries CLI-only blocks per environment:

- `WORKER` — the Worker's name, and optionally `deletedDurableObjects`: the
  Durable Object classes the next deploy permanently deletes. See
  [Retiring a Durable Object class](../kixx-dev/deploy.md#retiring-a-durable-object-class).
- `WORKER_VERSION` — optional. Exactly `compatibility_date`,
  `compatibility_flags`, `limits`, `placement`, `cache_options`, and
  `observability`, sent to Cloudflare as you wrote them. Any other key is
  rejected. Without a `compatibility_date`, a deploy uses the default of
  your `kixx-dev` version.

Resource blocks become bindings: `KEY_VALUE_STORE` (KV) and `CONTENT_STORE`
(KV and a Durable Object namespace), plus what your plugins declare.

**[`kixx-dev cloudflare provision`](../kixx-dev/cloudflare.md) creates the
KV namespaces** core and your plugins declare, or adopts one that already
has the recorded `namespaceName`, and records each `namespaceId` in
`cloudflare-config.jsonc`. The Durable Object namespaces are created by
Cloudflare when a deploy first declares their classes; provisioning checks
their binding names and reports them. Renaming or removing a Durable Object
class is not supported yet.

### Worker packaging

`cloudflare-server.js` is the entry module. It imports the generated
`cloudflare-registry.generated.js` and `routes.generated.js` (through
`virtual-hosts.js`), and re-exports `cloudflare-durable-objects.generated.js`,
which exports every Durable Object class. Those three files are generated
from the plugin manifests and committed. The CLI uploads every statically
reachable module as a separate ES module with comments removed; there is no
transpiling, tree shaking, or minification. The build rejects bare package
imports (including `node_modules` packages), modules outside the app
directory, extensions other than `.js` and `.mjs`, CommonJS, path-casing
mistakes, and `import()` with a non-literal specifier.

`cloudflare-config.jsonc` is not a module and is never uploaded. Before
packaging, `kixx-dev deploy` writes `cloudflare-config.generated.js` holding the
top-level fields and only the selected environment. `cloudflare-server.js`
imports it. Do not edit or commit that generated file; change
`cloudflare-config.jsonc` instead. It is the one generated file that is not
committed.

## Adding a new setting

1. Decide per-deploy vs. per-environment using the question at the top of
   this document.
2. Per-environment: add the key under each relevant environment section of
   `node-config.jsonc` and, if it applies to Cloudflare too,
   `cloudflare-config.jsonc`. Application code reads the selected section
   from `config.env`.
3. Per-deploy, non-secret: add the key to `example.env` with an explanatory
   comment, and to each `.env.<environment>` file that needs a value. Do not
   set `ENVIRONMENT` or `BUILD_ID` for Cloudflare.
4. Per-deploy, secret: declare it in `app/app.json` (with
   `"required": false` if a deployment may omit it), regenerate
   `example.env.secrets` with `kixx-dev generate`, then follow the order in
   [the secrets manifest](#the-secrets-manifest).
