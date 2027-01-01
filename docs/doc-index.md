Paths are relative to the repository root.

### Code Style Guide

docs/code-style-guide.md

Server-side JavaScript conventions: naming, formatting, argument objects, unused variables, private class members, async code, type detection, and inline comments. Does not apply to `kixx/vendor/`, `kixx/assertions/`, or `kixx/errors/`.

### Code Documentation Guide

docs/code-documentation-guide.md

JSDoc conventions for server-side JavaScript: supported tags, documenting the public contract, no JSDoc on module-private functions, and documenting events and classes.

### Plugin Guide

plugins/README.md

What a plugin is and how it is wired in: the `plugin.json` manifest reference (also the schema of core's `kixx/plugin.json` and the app's `app/app.json`), lifecycle modules and their order (`register`, `initialize`, `start`, `stop`, and on Cloudflare `wake`), the five generated files and how to regenerate them, routes and mounts, config defaults per target, declared secrets and the boot check, plugin content and its collisions with project content, declared template helpers, declared migrations and how they reach the app context, declared background jobs, their module's exports, and the plugin that must be installed for them to run, the grants a manifest adds to roles, pages and navigation added to the admin panel and the shell that hosts them, the deploy key check for operations endpoints, Cloudflare resources (KV namespaces, D1 databases, maps of R2 buckets) and Durable Object classes, installing and removing a plugin with `kixx-dev add` and `kixx-dev remove` (what each writes, and the rules that follow for a plugin author: dependencies, resource names from config paths, defaults, and Durable Object classes), contributing only when another plugin is installed, and thin entry points. Also the ports-and-adapters rules: the three roles, where Node.js and Cloudflare differences live, writing a contract, and checklists for adding a port or a platform.

### Server Error Handling

docs/server-error-handling.md

Expected operational errors versus programmer bugs and how each platform's server module applies the rule, turning assumptions into `assert*` checks, and wrapping and rethrowing with `cause`.

### Vendored Code

docs/vendored-code.md

The rules for code copied into `kixx/errors/`, `kixx/assertions/`, `kixx/vendor/` (acorn, marked, path-to-regexp, templating), and `devkit/lib/vendor/` (acorn, kixx-assert): unmodified releases only, the file set for Kixx and third-party libraries, changing Kixx libraries upstream first, adding, upgrading, and removing, and the `vendored-code.json` record and its digest.

### Kixx Library References

kixx/assertions/README.md, kixx/errors/README.md, kixx/errors/docs/README.md, kixx/vendor/templating/docs/README.md

API references for framework code under `kixx/`: the `is*` tests and `assert*` helpers with `AssertionError`; the operational-versus-unexpected error distinction, with a per-class reference for every error class (name, code, HTTP status, options) in `kixx/errors/docs/`; and the generic template engine and its API (`tokenize`, `buildSyntaxTree`, `createRenderFunction`). Prefer the Templating Guide for project template work.

### Testing Guide

test/README.md

The unit suite and the integration suite, and which one a test belongs in. Dependency injection of platform services, thin Durable Object shells, the shared fakes in `test/fakes/` and how to write one, the fixture project in `test/fixtures/`, shared conformance and golden suites and the rules for running one on a real platform, and the import hygiene rules, including the one that keeps the content compiler and the tooling entry platform-neutral. Also testing with `kixx-test` and `kixx-assert`: file conventions, imports, structure, setup patterns, hook semantics, timeouts, skipping, assertions, `MockTracker`, error and rejection tests, and writing good tests.

### Integration Suite

test-app/README.md

Running the integration suite against a real target: the test app (the skeleton, core, the admin, doc-store, job-queue, and object-store plugins, and the test-only `integration-probe` plugin with its test routes, Admin Panel page, two migrations, and five jobs), `run-local.js`, which builds and starts the test app on this machine and runs the suite against it, the runner's target options, its environment variables, the deploy key, the first administrator, signing in to the Admin Panel within its rate limits and without showing a secret, timeouts and path selection, and who runs it. Covers the probe, which runs shared conformance suites inside a running server: its protocol, mounting it, and using `createProbeClient` and `describeProbeSuite` in an integration test.

### Forms

kixx/forms/README.md

Turning untrusted input into a validated value with a form: the schema, constructor, `validate()`, and `toJSON()` every form has, HTML forms on `BaseForm` and their render metadata, API-only forms, and the normalization helpers in `form-fields.js`. Also using the CSRF helpers in `csrf.js`, who registers the `CsrfTokenSigner` service, and registering one in an app without the admin plugin.

### Cross-Site Request Forgery Protection

docs/cross-site-request-forgery.md

The CSRF threat model and the protection for browser HTML forms that sign in or mutate admin state: form rendering and submission, the signing secret and the plugin that owns it, per-handler enforcement (every new mutating HTML route must adopt it), token lifecycle, and tradeoffs.

### Configuration Internals

docs/configuration-internals.md

`parseJsonc`, `readConfig` and the config defaults it lays under a project's config, `resolveFilepath`, environment merging, and the boot check of declared secrets; the `*.jsonc.template` config templates, their `json` helper, and the Node.js and Cloudflare rendering contexts; and the checklist for adding a new setting.

### Content Compiler

kixx/content-compiler/README.md

The one compiler that turns a project's content into content objects and a Release manifest: the entry point a tool loads (`kixx/tooling/mod.js` and the two Node.js adapters), `compileProjectContent()` and `compileContent()`, the content source port and how to write a source, what is compiled and each object type, the result (`objects`, `release`, `report`, `graph`), stylesheet bundling and JavaScript comment stripping, plugin content and collisions, the template checks and what they can't see, the dependency graph, the limits, and every problem code. Also serving compiled content with no publish: `createCompiledContent()`, `ContentAddressableStore#supplyContent()` and `setContentSupplier()`, how a failing page is reported, and the development server's working-tree supplier and its `CONTENT_STORE.workingTree` switch.

### Code Fingerprint

kixx/code-fingerprint/README.md

Which project paths are content, agent files, tests, docs, or code (D40), with the classification table and its precedence; `classifyPath()` and `createPathClassifier()`; `computeCodeFingerprint()` and the format 1 serialization byte for byte, with a worked example; feeding it from `git ls-tree -r -z` (`parseGitLsTree()`) or Studio's workspace; the golden vectors; and the version rule.

### Publish Gates

kixx/publish-gates/README.md

The server's publish rules (CONT-4, CONT-5, CONT-6): the `prestage` and `publish` intents, the field table, `findBuildAssignmentProblems()` and `findReleaseProvenanceProblems()`, `assignReleaseThroughGates()` and its error codes (`BuildNotFound`, `BuildCodeUnknown`, `CodeFingerprintMismatch`), what `force` does and doesn't do, the development rule (`isDevelopmentEnvironment()`), and how Studio calls the gates in-process.

### Doc Store Plugin

plugins/doc-store/README.md

The document store plugin: its three services (`DocumentStore`, the platform `DocumentStoreEngine`, and `DocStoreDatabase` for SQL on the same database), installing it with `kixx-dev add doc-store` and what that writes, the `Migration` ledger and the migrations endpoints at `/admin-api/v1/migrations`, importing its classes only from `mod.js`, the `DOCUMENT_STORE` config per target and its D1 database, no secret and no database opened before the first operation, declaring secondary indexes with `defineIndexes()`, unsigned paging cursors and the 400 for a malformed one, backups through platform tools, its layout (`mod.js`, `lib/collections/`, `lib/database/`), and its two conformance suites.

### Collections

plugins/doc-store/docs/collections.md

The data source layer over doc-store: importing the bases from `mod.js`, backing stores, defining document store Collections and custom helpers, writes, reads, cursors, deletes, IDs and sort keys, secondary indexes, Records, table collections over SQL tables of your own (`BaseTableCollection`, `TableNotReadyError`), and the `DocStoreDatabase` SQL interface and its portable rules.

### Object Store Plugin

plugins/object-store/README.md

The object store plugin: its one service (`ObjectStore`), installing it with `kixx-dev add object-store` and the bucket names that writes, the `OBJECT_STORE`, `MEDIA`, and `FILES` config, its two buckets (`files`, and `media`, which every environment shares on Cloudflare), its public entries `mod.js` and `files-mod.js`, and its layout and tests.

### Object Store Guide

plugins/object-store/docs/object-store.md

Using the `ObjectStore` service: the five operations, keys, bodies, metadata, listing, errors, and limits; adding a bucket of the app's own on each target; where objects live on Node.js and Deno; and bucket names on Cloudflare.

### Media Guide

plugins/object-store/docs/media.md

The site's images at `/media/<sha256>.<ext>`: `uploadMedia()`, the one function every upload goes through, and `getMediaLimits()`; the deploy-key upload endpoint; the five types and how each is recognized by its bytes; the refusals and their codes; the immutable response; and the `MEDIA` config.

### Files Guide

plugins/object-store/docs/files.md

Uploads of any type at `/files/:fileId`, replaceable and unpublishable, only with the doc-store plugin installed: the public route, the transaction scripts and forms in `files-mod.js`, where records and content are kept, and the `FILES` config.

### Job Queue Plugin

plugins/job-queue/README.md

The background job queue plugin: its one service (`JobQueue`), installing it with `kixx-dev add job-queue`, the rule that declared jobs never run without it, the `JOB_QUEUE` config, the loop on Node.js and Deno and the Durable Object on Cloudflare, how schedules start on Cloudflare, operating it with `kixx-dev admin jobs` and the jobs endpoints, and its layout and tests.

### Background Jobs

plugins/job-queue/docs/jobs.md

Writing background jobs: declaring one in a manifest, a job module's exports, handlers and at-least-once delivery, enqueueing now or later with a dedupe key, UTC cron schedules, errors and retries, operating the queue, and testing a handler. The contract is `plugins/job-queue/lib/job-queue-interface.js`.

### Admin Plugin

plugins/admin/README.md

The admin plugin: installing it with `kixx-dev add admin` (which installs doc-store too), signing up, in, and out, making the first administrator, what is rate limited and by which address, its two secrets and the development fallback for `CSRF_TOKEN_SIGNING_SECRET`, the `ADMIN` config, the four roles and how any manifest adds grants to one, the Admin Panel at `/admin` (the dashboard, the invites page and its permissions, and the navigation built from every manifest's `adminPanel` key), its services (`CsrfTokenSigner`, `AdminRoles`, `AdminNavigation`), its four collections and the store each is in, the pages, templates, and assets it ships, and its public entry `mod.js` (`authorize`, `requirePermission`, `evaluatePermissions`).

### Adding a Page to the Admin Panel

plugins/admin/docs/admin-panel.md

For a plugin author, or an app, that adds a page to the Admin Panel: the `adminPanel` and `permissions` manifest keys with a worked example, the route module and why `authorize` belongs on it, where the page's content goes, the base template and the partial a page may use, its styles and its own script, what the page's template sees, the four navigation groups, and a checklist.

### Data Migrations

plugins/doc-store/docs/migrations.md

Migrations the app and plugins declare in their manifests and an operator runs one batch at a time through the Admin API with the deploy key: declaring one, the module contract, table-creating migrations through `DocStoreDatabase#batch()`, expand/contract deployment ordering, and an authoring checklist. Endpoints are documented in `usage-docs/kixx-app/admin-api.md`.

### Admin API

usage-docs/kixx-app/admin-api.md

For operators: the `/admin-api/v1` endpoints. The migrations endpoints (list, run one batch, dry runs, `force`, the ledger lifecycle and its 409s) and the media upload take the deploy key; so do the jobs endpoints, which list jobs and schedules, read one job, and retry a failed one. The admin plugin's invite endpoint takes the invite's token.

### Key/Value Store

kixx/key-value-store/README.md

Core's `KeyValueStore` service and its Collection and Record bases: records as JSON at `<TYPE>_<id>`, eventual consistency, `get`, `put` with expiration, and `delete`.

### Studio Plugin and Workspace Engine

plugins/studio/README.md, plugins/studio/lib/README.md, plugins/studio/lib/git/README.md, plugins/studio/lib/vfs/README.md, plugins/studio/lib/workspace/README.md

The studio plugin directory (no `plugin.json` yet, so nothing installs or ships it), its layout, the engine's style exception and web-platform-only rule, and running its tests. The engine's guide: how `git`, `vfs`, and `workspace` depend on each other, the storage port (`workspace-storage-interface.js`) with its Node.js adapter and a SQLite Durable Object's own storage on Cloudflare, `toKixxError()`, `computeCommitCodeFingerprint()`, runtime requirements, and schema versions. Then each library's API: the git client (clone, fetch, fetching one commit by oid with `fetchCommit`, commits from edits, push, stores and their contracts), the virtual file system, and the workspace (`sync()`, the conflict stop, resolving with `onto`, history reads, recorded versions and their retention, checkpoints, `restore()` and `discard()`, `revert()` and its conflict report, concurrency).

### Static Assets

kixx/static-assets/README.md

`StaticAssetRequestHandler` fingerprinted versus pathname modes and their caching headers, development assets (compiled from the working tree) and root-relative imports, and how the content compiler publishes CSS and JavaScript for production.

### Content

usage-docs/kixx-app/content.md

For app developers: where content lives, how a development server renders it from the working tree with no publish, what the pre-publish checks catch and don't, reading a failed check, declaring a template helper in `app/app.json` and the boot warning, collisions with plugin content, and unmatched files.

### Configuration

usage-docs/kixx-app/configuration.md

Where a runtime value belongs: per-environment values in `node-config.jsonc`/`cloudflare-config.jsonc` versus per-deploy environment variables (dotenv files or Cloudflare bindings) split by secrecy. Covers environment selection, config defaults, merging dotenv files, the server port, the generated `example.env.secrets` manifest, `DATA_DIRECTORY` and store paths, `CONTENT_STORE` and working-tree content in development, `JOB_QUEUE` settings, and Cloudflare bindings, secrets, resources, and packaging.

### Administrative Data API

usage-docs/kixx-app/admin-data-api.md

Version-checked JSON:API access to registered Collections at `/admin-data-api/v1/`, bypassing application workflows but not Record validation. Covers the exposure model, token grants, media types, discovery, resource documents and versions, writes, pagination, errors, audit logging, and the `File` resource and its limits.

### Frontend Development Guide

docs/frontend-development-guide.md

HTML, CSS, and browser JavaScript conventions: where frontend source lives (`pages/`, `templates/`, `static-assets/`, `public/`) and how `page.json` directives treat files, public pages as the default, the Admin Panel's own templates, stylesheet bundle, and script in the admin plugin, no inline styles, stylesheet organization and formatting, BEM, design tokens, the `light-dark()` scheme and theme toggle, typography, layout primitives, composition, page-local CSS, `data-js-behavior` hooks in `site.js`, and verifying frontend work.

## v6 Reference App

Guides for code that is still in `reference-app/`: v6 starter-app material, not maintained or runnable. Read them when extracting that code.

### Transaction Scripts

reference-app/app/transaction-scripts/README.md

Domain logic as one async function per user action: when not to write one, files and signatures, return values, calling Collections and external services, and error handling.

### Presentation Layer Guide

reference-app/app/presentation/README.md

HTTP and Hyperview integration: route patterns, handler and middleware execution order, response cache policy, reverse routing and target names, request handlers and error handling, `HyperviewPageHandler`, and the `RequestContext`, `ServerRequest`, and `ServerResponse` APIs. Its Forms and CSRF sections are superseded by `kixx/forms/README.md`. Covers recipes (page, form workflow, JSON:API endpoint, static assets), page context, and the `/admin` sidebar.

### Administrative Data API Resources

reference-app/app/admin-data-api/README.md

Registering a Collection as an Administrative Data API resource: the registration shape, rules the registry enforces, and where the contract is tested.

### Templating Guide

reference-app/templates/README.md

Kixx Mustache-style templates as rendered by Hyperview: the Hyperview context, expressions and name resolution, sections, falsiness, delimiters, whitespace, built-in helpers, Hyperview helpers (`assetUrl`, `formatDate`, `markup`, `truncate`), HTML escaping, partials, custom helpers, and errors.

### Admin Panel Style Guide

plugins/admin/pages/admin/style-guide/

The Admin Panel's UI reference, served at `/admin/style-guide` (admin sign-in required); it describes the panel's own stylesheet, not the site's theme. Each subdirectory is one page whose content is in `body.html`. Start with `aesthetic/`. Foundation pages (`typography/`, `colors/`, `layout/`) and component pages (`buttons/`, `callouts/`, `cards/`, `forms/`, `text-fields/`, `multi-line-text-areas/`, `copy-fields/`, `table-lists/`) document markup, variants, and usage rules. Read the relevant pages before writing or reviewing a panel page, and add a page (plus a link in `plugins/admin/templates/partials/admin/nav.html`) when creating a shared component.
