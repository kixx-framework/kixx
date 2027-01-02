# Integration Suite

The integration suite checks Kixx code against the real systems under it: Cloudflare Workers with real KV, Durable Objects, and D1, and Node.js and Deno hosts. It covers what the unit suite's fakes stand in for: every adapter on its real platform, entry points and Durable Object classes, platform limits, data that must outlast a restart or a deploy, and differences between runtimes.

It is apart from the unit suite. `run-tests.js` at the repository root never collects this directory. CI runs it in a job of its own, against a test app started on the runner. What belongs in each suite is in the Testing Guide, `test/README.md`.

> **Status:** The suite checks that the test app is up with production settings, serves its pages from a published Release, takes a publish, refuses and records build writes as protocol 4 says, guards its Publishing API with the deploy key, runs doc-store's migrations endpoints with the test plugin's two migrations, uploads and serves media, takes a File through its life, runs, lists, and retries background jobs, and signs administrators in and out of the Admin Panel, signs them up from invites, and checks what each role sees there (`test/all-targets/`), and runs all ten probe suites inside it (`test/probe/`). On the local target it also starts servers of its own to check what only a process can show: signals, exit codes, boot failures, a restart, and development mode, and it runs the real `kixx-dev` against one of them: `env create`, `publish`, `release list`, `release assign`, `admin migrations`, `admin jobs`, and `media upload`; it also runs the real `kixx-dev add` and `kixx-dev remove` against a copy of the built test app, with no server (`test/local/`). The tests run against the local target, on Node.js and on Deno, in CI and with `run-local.js`. `kixx-dev` runs against a server on the local target only; on Cloudflare it provisions (see below). No test app is deployed yet, so the `cloudflare`, `nodejs`, and `deno` targets have never been run, and won't be until the operator runs them: the Cloudflare-only tests (`test/cloudflare/`) are written, and checked against the fakes in the unit suite, but have never met the platform. Two of them need no deployed test app, because each makes and deletes a throwaway environment of its own on a Cloudflare account: `test/cloudflare/kixx-dev-provision.test.js` runs `kixx-dev cloudflare provision` and `kixx-dev secrets` (see "Provisioning on Cloudflare"), and `test/cloudflare/kixx-dev-deploy.test.js` runs `kixx-dev deploy` and `kixx-dev deploy-key rotate` (see "Deploying on Cloudflare"). The unit suite boots the built test app on the Node.js adapters and as a Worker against fakes (`test/skeleton/test-app.test.js`), and the unit tests of the runner, `run-local.js`'s logic, the helpers, the probe, and the plugin are in `test/test-app/`.

```
test-app/
├── run-tests.js                  # The runner
├── run-local.js                  # Builds and starts the test app here, runs the suite, stops it
├── deploy-cloudflare.js          # Deploys the built test app to the Cloudflare target with kixx-dev (the operator's)
├── clear-cloudflare.js           # Empties the Cloudflare target (the operator's)
├── lib/
│   ├── local-target.js           # run-local.js's logic
│   ├── first-administrator.js    # Creates a test app's first administrator over HTTP
│   ├── server-process.js         # Starts, watches, and stops a server process
│   ├── targets.js                # The base URL of each named target
│   ├── deploy-test-app.js        # deploy-cloudflare.js's logic
│   └── clear-test-app.js         # clear-cloudflare.js's logic
├── integration-probe/            # The test app's test-only plugin: mounts the probe and the test routes, adds a page to the Admin Panel, declares two migrations and five jobs
├── cloudflare-config.jsonc       # The test app's Cloudflare config
├── pages/about/                  # The test app's /about page, overlaid on the theme
├── build/                        # The built test app (git-ignored)
├── deployed/                     # The git repository the Cloudflare target is deployed from (git-ignored)
├── probe/                        # Runs shared suites inside a target
│   ├── probe-handler.js          # In the target: lists and runs a suite's tests
│   ├── probe-client.js           # On the laptop: createProbeClient(), describeProbeSuite()
│   └── probe-suites.js           # The suites the probe can run
└── test/                         # Integration tests (*.test.js)
    ├── all-targets/              # Tests that run on every target
    ├── probe/                    # One file per probe suite; they run on every target
    ├── local/                    # Tests that start their own server process, one of them for the real kixx-dev; local target only
    ├── cloudflare/               # Platform checks, and kixx-dev provisioning and deploying; Cloudflare target only
    └── test-helpers/
        ├── target.js             # getBaseUrl(), getDeployKey(), getTarget(), getAdministrator(), describeOnTarget(), fetchWithDeployKey()
        ├── admin-browser.js      # createAdminBrowser(): keeps cookies, posts forms, names an address of its own
        ├── admin-workflows.js    # getFirstAdministrator(), signIn(), createInvite(), signUp(), createAccount()
        ├── admin-cookies.js      # Asserts the session and CSRF cookies, and a CSRF token, without showing one
        ├── cookies.js, html.js   # A cookie jar; the values of a page's inputs
        ├── publish.js            # publishContent(), stageRelease(): a publish over HTTP
        ├── media-fixtures.js     # The only images a test may upload as media
        ├── local-server.js       # startLocalServer(): a test app of a test's own, on a free port
        ├── run-command.js        # runCommand(): a command line tool as a child process
        ├── long-run.js           # startLongRun(): a command that may outlast one test
        ├── build-poller.js       # startBuildPoller(), summarizePoll(): polls a site across a deploy
        ├── kixx-dev-session.js   # createKixxDevSession(): steps, kixx-dev runs, hidden values, and clean-up for the Cloudflare tests
        └── cloudflare-api.js     # createCloudflareApi(): reads and deletes for the Cloudflare tests and clear-cloudflare.js; no bucket's objects
```

## The Test App

The test app is a real Kixx project: the project skeleton (`devkit/templates/project/`), core, the 2027 Theme's content (`themes/2027/`), an `/about` page, the admin, doc-store, job-queue, and object-store plugins (`plugins/admin/`, `plugins/doc-store/`, `plugins/job-queue/`, `plugins/object-store/`), and one test-only plugin, `integration-probe`. Build it from the repository root:

```
node tools/build-test-app.js
```

It writes `test-app/build/`, replacing what it built before. The directory is git-ignored, never linted, and never read by the unit suite. Building runs nothing and contacts nothing.

- **It is written by the writer `kixx-dev new` uses** (`devkit/lib/scaffold/write-project.js`), named `kixx-test-app`, with its `kixx.lock.json`, its `.kixx/config.json` (`production` on `main`), and an empty `.env.development.secrets`. Every skeleton file is the skeleton's, but for the project name in `README.md`, `node-config.jsonc`, and `virtual-hosts.js`, and `cloudflare-config.jsonc`, which is replaced by `test-app/cloudflare-config.jsonc` with the names of two R2 buckets added: the test app's Cloudflare resources are its own. It records the Cloudflare target's real resources, which the operator provisioned: the `kixx-test-app` Worker (`https://kixx-test-app.kixx.workers.dev`), the operator's test account id, the ids of its two KV namespaces, and the name of its D1 database, `kixx-test-app-document-store` (its id is added once the operator provisions it). None is a secret, and they change only when the operator re-creates the namespaces or the database.
- **Every theme file is the theme's, byte for byte**, laid in at the project root as `kixx-dev new` lays it in. The theme's home page is the test app's `/`.
- **`test-app/pages/about/` is overlaid at `pages/about/`.** A new project has only the theme's home page, and the suite needs a second page in a subdirectory. It renders inside the theme's base template.
- **admin, doc-store, job-queue, and object-store are installed as a project installs them.** The builder passes `plugins: [ 'admin', 'doc-store', 'job-queue', 'object-store' ]` to the writer, which copies them from the payload to `plugins/`, byte for byte, as `kixx-dev add` does. The test app writes nothing into them: where the probe's imports reach one of their files, the installed copy is the one it finds.
- **The writer names the buckets.** It adds `kixx-test-app-files` and `kixx-test-app-media` to the built `cloudflare-config.jsonc`. The tracked file doesn't hold them, and doesn't need to: provisioning finds a bucket by its name and records nothing for it. The tracked file does name the D1 database, so the writer adds nothing there.
- **The plugin is installed the way any plugin is.** `test-app/integration-probe/` is copied to `plugins/integration-probe/`, and the generator wires its routes and lifecycle modules through the registries. The source sits two levels below the repository root, as a plugin sits two levels below a project root, so its imports (`../../kixx/…`, `../../test-app/probe/…`, `../../plugins/doc-store/…` from its root) are the same in both places. It depends on doc-store, job-queue, and object-store, and not on admin, which it only adds a page to. It declares two migrations in `migrations/`: `2026-12-18-create-probe-rows` creates a table, `integration_probe_rows`, in the doc-store database, and `2026-12-18-fill-probe-rows` fills it in two batches. Both are safe to run again. It also declares five jobs in `jobs/` (see "The test jobs" below).
- **What the plugin imports comes along.** The probe and the conformance suites it runs are copied to the same paths they have here (`test-app/probe/`, `test/kixx/…`, `test/plugins/…`), so the project root holds everything a Worker bundle needs.

The plugin mounts these routes at `/integration-probe`, all behind the deploy key:

| Route | Answers |
|---|---|
| `GET` or `POST /integration-probe/probe` | The probe (see "The Probe"), with all ten suites. |
| `GET /integration-probe/environment` | `{ target, environment, buildId }`. `target` is `node` (Node.js and Deno) or `cloudflare`. |
| `GET /integration-probe/hold?ms=<n>` | `{ held }`, after waiting `n` milliseconds, at most 5,000. A test uses it to have a request in flight when it sends a signal. |
| `GET /integration-probe/unexpected-error` | Nothing: it throws a plain `Error`, as a bug would. A Node.js or Deno server answers 500 and exits with code 1. |
| `GET /integration-probe/key-value-keys?prefix=<p>` | `{ prefix, count }`: how many keys the app's key/value store holds under the prefix. Node.js and Deno only; 404 on Cloudflare. The port has no listing, so the plugin's Node.js adapter reads the store's SQLite file through a read-only connection. |
| `POST /integration-probe/jobs` | 201 with what the queue recorded (`id`, `status`, `runAt`, and so on), after enqueueing one of the plugin's own jobs from a JSON body `{ name, payload, key, delaySeconds }`. 400 for any other job, and for the scheduled one. |
| `POST /integration-probe/files?filename=<name>` | 201 `{ id, isPublished }`: a new File, unpublished, from the raw body. |
| `PUT /integration-probe/files/<id>?filename=<name>` | `{ id, isPublished }`, after replacing the File's bytes with the raw body. |
| `POST /integration-probe/files/<id>/publish`, `/unpublish` | `{ id, isPublished }`. |
| `DELETE /integration-probe/files/<id>` | `{ id, isPublished }`, after deleting the File and its bytes. 409 for a published one. |
| `POST /integration-probe/platform-checks/<name>` | `{ name, observation }`: one platform check, run against the target's real bindings (see "Platform Checks"). Cloudflare only; 404 on Node.js and Deno. |

The file routes run the transaction scripts of `plugins/object-store/files-mod.js`, because Files has no HTTP upload of its own until the Admin Panel is a plugin. **No route lists objects, or deletes one by its key.** Add none: a deployed test app must not carry one.

**The test jobs.** The queue has no HTTP enqueue, so the plugin's route puts these on it:

| Job | What it does |
|---|---|
| `integration-probe-succeeds` | Completes, with any payload. |
| `integration-probe-fails` | Fails at once with an expected error that isn't retried. |
| `integration-probe-times-out` | Waits for its signal. One attempt, with a 1-second timeout. |
| `integration-probe-slow` | Takes four seconds. |
| `integration-probe-scheduled` | Does nothing, every 15 minutes (`*/15 * * * *`). No request can enqueue it. |

**The schedule never stops on a deployed test app.** From the first request after its first deploy, the queue enqueues that job every 15 minutes, also when no test runs. `clear-cloudflare.js` ends it, because the queue goes with the Worker.

The plugin also ships one page, `/integration-probe-page` (`pages/integration-probe-page/`), so a development server has a plugin page to render and a published Release holds one.

**The panel page.** The plugin adds one page to the Admin Panel, `/admin/integration-probe`, the way `plugins/admin/docs/admin-panel.md` describes: a route in `panel-routes.js`, a link, and a grant that lets a `developer` open it. Its content is in `panel/pages/`. It is behind the panel's sign-in, not the deploy key, and shows the name of the adapter the target runs on.

Its `routes.js` is platform-neutral. Each target's lifecycle module (`adapters/node/plugin.js`, `adapters/cloudflare/plugin.js`) registers the `IntegrationProbe` service, which holds the target's name and a factory for each port suite, built over that target's own adapters and bindings:

| Suite | On Node.js and Deno | On Cloudflare |
|---|---|---|
| `key-value-store` | The app's own store. No wait after a write. | The app's own store and namespace. Waits 1,100 ms after a write: Workers KV takes one write a second to a key. |
| `content-store` | A new store for each test, in its own directory under `<data directory>/integration-probe/content-store/`. | A new store for each test over the app's own bindings, with a wire format of its own (`probe-<random id>`). |
| `logger-writer` | The adapter over a sink the test reads back, never a process stream. | The adapter over a sink the test reads back, never the console. |
| `server-request` | The adapter over a stand-in for `http.IncomingMessage`. | The adapter over a `Request`. |
| `doc-store-engine` | A new engine for each test over a database file of its own under `<data directory>/integration-probe/doc-store/`. | A new engine for each test over the app's own D1 database, with the probe's index set (below). |
| `doc-store-database` | The app's own `DocStoreDatabase` service, on the app's own database file. | The app's own `DocStoreDatabase` service, over the app's D1 binding. |
| `job-queue` | The app's own `JobQueue` service, whose loop runs the jobs. Looks at a job every 200 ms, for up to 8 seconds, until it has finished. | The app's own `JobQueue` service, whose Durable Object runs the jobs in its alarm. Looks at a job the same way. |
| `object-store` | The app's own `ObjectStore` service, on the `files` bucket. No wait after a write. | The app's own `ObjectStore` service, on the `files` bucket. Waits 1,100 ms after a write: R2 takes one write a second to a key. |

**The document store's index columns.** An engine adds a generated `key_<name>` column to its `documents` table for each secondary index it is given, and drops every `key_*` column it isn't given. Engines with different index sets on one long-lived database would undo each other's columns. So on Node.js and Deno each engine test gets a database file of its own. On Cloudflare there is one D1 database: every engine the probe builds there takes the index set in `integration-probe/lib/doc-store-indexes.js`, after checking it holds what its test asks for, and the Cloudflare lifecycle module declares the same set on the app's own document store. When the engine conformance suite declares a new index, add it there; until then its test fails on Cloudflare, naming the index.

**What a Cloudflare probe run leaves behind.** The content store has no delete. Each content store test's wire format names one Durable Object instance and a few KV keys that nothing else shares, and they stay after the test. The suite doesn't clean them up. The operator clears them with `clear-cloudflare.js` when it matters (see "The Cloudflare Target"). On Node.js and Deno each test leaves one directory under the data directory. The document store engine tests leave their rows in the app's D1 database, each under a document type of its own, and the database suite's tests drop the tables they make. The object store tests leave their small objects in the `files` bucket (`kixx-test-app-files` on Cloudflare), each under a key of its own that begins with `conformance/`. Nothing here removes them; the operator can empty that bucket in the Cloudflare dashboard at any time. The suite never touches the `media` bucket. The job queue tests leave their jobs in the app's own queue, most of them due an hour later, when they run and do nothing. The queue deletes completed jobs after 7 days and failed ones after 30.

On Cloudflare the plugin declares one Durable Object class of its own, `IntegrationProbeSqlStore` (config `INTEGRATION_PROBE.durableObject`, binding `INTEGRATION_PROBE_SQL_STORE` by default), for the `sql.exec` platform checks. Its file is a thin shell over `integration-probe-sql-store-core.js`, and `test/kixx/import-hygiene.test.js` lists it: it is the only file under `test-app/` that imports a `cloudflare:*` module.

To add a test route, add it to `test-app/integration-probe/routes.js`. A route that needs a platform service takes it from the `IntegrationProbe` service, never from an import.

## The First Administrator

Tests that sign in to the Admin Panel need one `root-admin` on the target. The admin plugin makes it from `ADMIN_BOOTSTRAP_TOKEN`, a secret that works once as an invite.

**On the local target** `run-local.js` does it, for each run (see "Running the Suite Locally").

**On a deployed target** the operator does it, once:

1. Give the app's server two secrets, each a new long random value: `CSRF_TOKEN_SIGNING_SECRET`, without which it doesn't boot, and `ADMIN_BOOTSTRAP_TOKEN`. On Cloudflare: `kixx-dev secrets set -e production <name>`, which asks for the value. On a Node.js or Deno host: in `.env.<environment>.secrets`.
2. Deploy, and publish the content.
3. Open `/users/admin/new?invite=<the bootstrap token>` on the target in a browser, and create the account with a password of at least 12 characters.
4. Keep the email address and the password where you keep the deploy key, and set them as `INTEGRATION_TESTS_ADMIN_EMAIL` and `INTEGRATION_TESTS_ADMIN_PASSWORD` when you run the suite.

The token is spent after step 3, and the account stays in the target's document store. `clear-cloudflare.js` leaves that store as it is, so the account is still there after a clear. To make another administrator, sign in and create an invite, or set a new bootstrap token.

## Signing In to the Admin Panel

The suite runs from one address and shares one store, and the admin plugin counts failures by client address: five failed sign-ins or ten failed sign-ups lock an address out for 15 minutes, and three guessed invites lock it out of every sign-up for an hour. So each browser a test makes with `createAdminBrowser()` names an address of its own in `X-Forwarded-For`.

- **The local target trusts it**, so one test's failures never count against another test, or a rerun.
- **Cloudflare sets the address itself**, and so does a reverse proxy. There every browser shares your address, so the suite fails on purpose as little as it can: two sign-ins, which the next sign-in clears, and one sign-up, which the next sign-up clears. **No test opens an invite that never existed.** Add none: nothing clears that count.
- **The first administrator signs in once a run**, and every file shares that session. A wrong `INTEGRATION_TESTS_ADMIN_PASSWORD` counts about five failures, so wait 15 minutes after you correct it.
- **On Cloudflare the browser leaves 1.1 seconds between two sign-in or sign-up posts**, because each writes the address's counter, and Workers KV takes one write a second to a key.

**No message may show a secret**, because CI's output is public. That means a password, a session or CSRF cookie, a CSRF token, and an invite's link, and so any page or redirect that could hold one. Say what was missing: `assert(page.html.includes(...), 'the page has no ...')`, and `assertStatus()` and `assertRedirect()` from `admin-browser.js`. Never compare such a value with `assertEqual()` or `assertMatches()`, which print it.

**What these tests leave behind.** Each run makes five accounts, each with a random address at `kixx-test.example` and a password nobody keeps, and their invites. Nothing removes an account. No invite that still works is left by a run that passes.

## Who Runs It

- **Agents** write integration tests. An agent never runs `run-local.js`, `run-tests.js`, `deploy-cloudflare.js`, or `clear-cloudflare.js`, and never deploys a target. It pushes, then reads the CI job.
- **CI** runs the suite against the local target on every push: the `integration-local` job, once on Node.js and once on Deno.
- **The operator** runs it against the local target on a laptop, and against the deployed targets before each release and after a change to platform-facing code.

## Running the Suite Locally

One command builds the test app, starts it on this machine, runs the suite against it, and stops it. From the repository root, after `npm install`:

```
node test-app/run-local.js           # a Node.js server, tested from Node.js
deno run -A test-app/run-local.js    # a Deno server, tested from Deno
```

It does this, in order:

1. Stops at once if anything already answers at `http://localhost:2026/`.
2. Builds the test app into `test-app/build/`.
3. Makes a temporary data directory, and this run's secrets: a deploy key, a CSRF signing secret, a bootstrap token, and the first administrator's password.
4. Starts `test-app/build/node-server.js --environment production --port 2026` with the runtime it runs on, and waits up to 15 seconds for it to answer.
5. Creates the first administrator, a `root-admin`, with one `POST /admin-api/v1/users/invite` that has the bootstrap token as its bearer. When that fails, no test runs.
6. Runs `run-tests.js --local` with the same runtime. Arguments after the script's name go to the runner, so `--skip` and pathnames work (see "Running the Suite Against a Target").
7. Sends the server `SIGTERM` and waits for it to exit.

Its exit code is the runner's, or 1 when the server didn't start, the administrator couldn't be created, or the server didn't exit with code 0.

It sets these in the server's environment, and nothing else. Variables named `INTEGRATION_TESTS_*` in your shell are not passed to the server.

| Variable | Value |
|---|---|
| `DEPLOY_KEY_HASH` | The hash of the run's deploy key. |
| `CSRF_TOKEN_SIGNING_SECRET` | The run's CSRF signing secret. The app doesn't boot in production without one. |
| `ADMIN_BOOTSTRAP_TOKEN` | The run's bootstrap token, spent before the tests run. |
| `BUILD_ID` | `integration-<time>`. |
| `TRUST_PROXY` | `true`, so a test can name its own client address in `X-Forwarded-For`. |
| `DATA_DIRECTORY` | The temporary data directory. The stores and the server's log (`server.log`) are in it. |

The runner gets the key as `INTEGRATION_TESTS_DEPLOY_KEY`, and the administrator's account as `INTEGRATION_TESTS_ADMIN_EMAIL` and `INTEGRATION_TESTS_ADMIN_PASSWORD`. The secrets travel in the two children's environments only, and the token and the password in that one request to the local server. They are never printed and never on a command line.

A passing run removes the data directory. A failing run keeps it, prints the path of the server's log, and prints the log's last 60 lines, leaving out the requests the server answered.

The logic is in `lib/local-target.js`. It starts the server through `lib/server-process.js`, which a test that needs a server of its own also uses: `startServerProcess()` starts a project's entry point on a port, `waitUntilReady()` waits for it to answer, `signal()` sends it a signal, `exited` resolves its exit code and output, and `stop()` ends it. A test that starts a server calls `stop()` in a `finally`. It sends a signal with `process.kill`, never the child's own `kill()`: under Deno that makes the exit report the signal sent in place of the server's exit code.

## Running the Suite Against a Target

The runner starts nothing and deploys nothing. It points the tests at a target that is already up: a test app on this machine, run under Node.js or Deno with production settings, or a deployed one.

It uses the repository's dev dependencies, so run `npm install` once at the repository root. This directory has no `package.json` and no install step of its own.

From the repository root:

```
node test-app/run-tests.js --local             # http://localhost:2026/
node test-app/run-tests.js --cloudflare        # https://kixx-test-app.kixx.workers.dev/
node test-app/run-tests.js --nodejs            # https://nodejs-test.kixxframework.dev/
node test-app/run-tests.js --deno              # https://deno-test.kixxframework.dev/
node test-app/run-tests.js --base-url <url>    # any other target
deno run -A test-app/run-tests.js --local      # the same runner on Deno
```

Use one target option, or none and set `INTEGRATION_TESTS_BASE_URL` yourself. `--nodejs` and `--deno` are the test app on a host, run by Node.js and by Deno. The `cloudflare` URL is the `kixx-test-app` Worker's address on the operator's test account. The `nodejs` and `deno` URLs are the two environments of the operator's test host, one server that runs the test app under Node.js and under Deno side by side.

The runner works from any directory, for example `node kixx/test-app/run-tests.js --local` from the directory above the repository. Pathname arguments resolve from where you are.

To run part of the suite, pass pathnames after the options. To leave part out, pass `--skip <path>`, as often as needed. Every pathname must be inside `test-app/test/`.

```
node test-app/run-tests.js --local test-app/test/some-directory
node test-app/run-tests.js --local --skip test-app/test/some-file.test.js
```

- **Each test gets 10 seconds.** That is a ceiling. A block's own `timeout` can't raise it.
- **A selection with no test files fails**, with exit code 1, so an empty suite never reads as a passing one.
- **A bad invocation fails before any test file is imported**, so before any request is made.

## Environment Variables

| Variable | Use |
|---|---|
| `INTEGRATION_TESTS_BASE_URL` | Required. The target's base URL, an absolute `http:` or `https:` URL. A target option sets it. |
| `INTEGRATION_TESTS_TARGET` | Set by the runner to `local`, `cloudflare`, `nodejs`, or `deno` when a named target is used. Otherwise the runner clears it. |
| `INTEGRATION_TESTS_ENVIRONMENT` | Optional. The environment the target's server runs as, which the boot test checks. Defaults to `production`. Set it for a host that runs another environment, such as `deno-host` on a separate Deno host. |
| `INTEGRATION_TESTS_RATE_LIMIT` | Optional. Set to `1` to run the deploy key's rate-limit test on a target other than `local`, where it always runs. See "What the Suite Covers". |
| `INTEGRATION_TESTS_DEPLOY_KEY` | The target's deploy key, for tests that call a protected route such as the probe. `run-local.js` sets it. For any other target, set it yourself. |
| `INTEGRATION_TESTS_ADMIN_EMAIL`, `INTEGRATION_TESTS_ADMIN_PASSWORD` | The account of the target's first administrator, for tests that sign in to the Admin Panel. `run-local.js` creates it and sets both. For any other target, create it once and set them yourself (see "The First Administrator"). A test that signs in fails, naming both, when either is missing; no other test needs them. |
| `INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN` | For `test/cloudflare/kixx-dev-provision.test.js`, `test/cloudflare/kixx-dev-deploy.test.js`, `deploy-cloudflare.js`, and `clear-cloudflare.js`: a Cloudflare API token with the permissions `usage-docs/kixx-dev/cloudflare.md` lists, "Workers R2 Storage: Edit" among them, because the test app installs object-store. R2 must also be enabled on the account, in the dashboard. A secret. Each test fails at once, naming this variable and the next, when either is missing. |
| `INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID` | For the same two tests: the Cloudflare account they provision in, 32 hex characters. Optional for the two scripts: the test app's config records the account. |
| `INTEGRATION_TESTS_CLOUDFLARE_ZONE` | Optional, for the provisioning test: a zone name, such as `example.com`, active in that account. With it, the test also attaches and checks a custom domain, `it-<run id>.<zone>`. |

The deploy key, the administrator's password, and the Cloudflare API token are secrets. Set them in the environment only. None has a command-line option, because a secret on the command line leaks into shell history and process listings, and none ever goes in a tracked file. The runner reads none of them.

Tests read these through `test/test-helpers/target.js`:

- `getBaseUrl()` returns the base URL without a trailing slash.
- `getDeployKey()` returns the key, or `null` when none is set.
- `getAdministrator()` returns `{ emailAddress, password }` of the first administrator, and throws, naming both variables, when either is missing. Call it in a test or a `before`, never while a file is imported, so that a run without the account fails only the tests that sign in.
- `getExpectedEnvironment()` returns the environment named by `INTEGRATION_TESTS_ENVIRONMENT`, or `production`.
- `getTarget()` returns `local`, `cloudflare`, `nodejs`, or `deno`, or `null` for a target given by URL.
- `fetchWithDeployKey(pathname, init)` sends a request to the target with the key as a bearer token. It follows no redirect, and an error from it names only the method and the path.

`test/test-helpers/local-server.js` is for the tests in `test/local/`. `startLocalServer(options)` starts a test app on a free port with the runtime the runner runs on, and resolves once it answers. By default it runs the build in `production` with a deploy key, a CSRF signing secret, a build id, and a data directory of its own. The server it resolves has `origin`, `fetch(pathname, init)` (with its deploy key), `signal(name)`, `exited`, `exitWithin(milliseconds)`, and `close()`, which stops it and removes its data directory. Call `close()` in a `finally`. `copyBuild()` copies the build for a test that edits a file: nothing writes into `test-app/build/`. Whatever a test leaves running is killed when the runner exits.

`test/test-helpers/run-command.js` is for a test that runs a command line tool. `runCommand({ command, args, cwd, env, timeout })` runs a command to its end as a child process and resolves `{ exitCode, stdout, stderr }`, whatever the exit code. The child gets exactly the `env` it is given, which may hold a secret: nothing prints it or returns it. A child still running at the timeout (5 seconds unless given) is killed, and the call rejects with what the child wrote. It also rejects, with a message that says so, when the command isn't found. Never pass a secret as an argument: a rejection names the command and its arguments. The child's stdin is never a terminal: it is empty, or holds `input` (a string, which may be a secret value) and then ends.

`test/test-helpers/publish.js` publishes content to a target through its Publishing API: `publishContent({ baseUrl, deployKey, files, pluginContentRoots, templateHelpers })` compiles the files, uploads the objects the store lacks, creates the Release, and assigns it to the build the target runs. The first assignment pre-stages the build with a made-up commit and code fingerprint; later ones are content-only publishes. The unit suite uses the same helper against a project booted on `127.0.0.1` (`test/skeleton/`).

**The helper keeps a live commit it finds.** A publish to a build that exists names the commit the build already serves (its `liveSourceRevision`, or the commit of its code), unless the caller passes a `sourceRevision`. Only a build the helper stages itself gets the made-up commit. So a run against a host the operator published to with `kixx-dev` leaves the live commit where it was, and the operator's next `kixx-dev publish` still passes its "contains the live commit" check. `chooseSourceRevision()` is the choice.

`test/test-helpers/media-fixtures.js` holds the images the media tests upload: one real one-pixel image of each of the five types, and an SVG and a text file that are refused. **Upload no other image as media.** Media is never deleted, in a test account too, and the same bytes always make the same object, so with fixed images the media bucket never grows. No test deletes from it.

Integration tests that publish use four more functions from that file, which take the target and the key from the environment:

- `ensurePublished()` publishes the test app's content once for the run. Call it in a `before`. Every test file shares the one publish, so no file depends on another having run first.
- `publishTestAppContent(extraFiles, target)` publishes the test app's content with extra files and assigns that Release. `target` (`{ baseUrl, deployKey }`) names a server the test started itself.
- `stageRelease(extraFiles, target)` stores a Release of the test app's content with extra files and assigns it to no build, so the running build serves what it served. A test that writes to builds of its own assigns it.
- `readTestAppContent()` reads the test app's content: the theme's (`themes/2027/`), the `/about` page (`test-app/pages/`), the admin plugin's pages, templates, and static assets, and the test-only plugin's two pages, at the paths they have in the built test app.

Every Release a test assigns holds the theme's files, so the theme's pages render whichever test published last.

## What the Suite Covers

| Files | Target | Checks |
|---|---|---|
| `test/all-targets/boot.test.js` | Every | The app is up in `production`, and its test routes are behind the deploy key. |
| `test/all-targets/pages.test.js` | Every | Pages through the base template, the fingerprinted stylesheet and its cache policy, a public file, a 404, a `HEAD`, and a new page from a second Release with no restart. |
| `test/all-targets/publishing-api.test.js` | Every | Discovery at protocol 4, an upload, a Release, an assignment, and the Activation in the build's history. |
| `test/all-targets/publish-gates.test.js` | Every | The build writes protocol 4 refuses and records, on build ids of the run's own: a content-only publish to a build never assigned (404 `BuildNotFound`); a pre-stage that sets the build's code and live commit; a publish that repeats the build's Release, which moves the live commit and writes no Activation; another code fingerprint, with and without `force` (409 `CodeFingerprintMismatch`); a forced publish and a rollback, each recorded on its Activation; a pre-stage with other code (409 `BuildCodeMismatch`); a stale `expectedAssignmentId` (412 `BuildPointerConflict`). |
| `test/all-targets/deploy-key.test.js` | Every | A missing and a wrong key are refused with 401, and the right key passes. The rate limit: the 21st failure from one address gets 429 with `Retry-After`, and the right key still passes. |
| `test/all-targets/doc-store-migrations.test.js` | Every | doc-store's migrations endpoints with the probe plugin's two migrations: the list with owners; dry runs, one following a cursor, and a bad cursor (400); forced real runs; an applied migration refused without `force` (409 `MigrationAlreadyAppliedError`); a migration finished over two batches, with its stats in the ledger; no deploy key (401). The ledger and the table outlive a run, so every step starts from what an earlier run left, and each run uses `force` where one is needed. |
| `test/all-targets/media.test.js` | Every | An image of each of the five types: the upload with the deploy key (201, or 200 when an earlier run stored it), the same upload again (200, same path), and the `GET`, `HEAD`, and 304 at its `/media/` path, with its type, etag, and immutable cache header. An SVG and a text file refused (415), and an upload with no deploy key (401). On `local` only, because the body is 10 MB: a file one byte over the limit refused (413). |
| `test/all-targets/files.test.js` | Every | One File, through the probe plugin's routes, read at `/files/<id>` after each step: created and not served; published and served, with an etag, a 304, and a `HEAD`; its bytes replaced, under another etag; refused deletion while published (409); unpublished; deleted. |
| `test/all-targets/job-queue.test.js` | Every | A job due in 3 seconds that has run by the first request after 8 seconds of silence: on Cloudflare only the Durable Object's alarm can have started it. A job that times out, recorded as `JobTimeoutError`, while the site keeps answering and the queue keeps running. The jobs endpoints: one job with its payload and error; the list, filtered and page by page; a failed job retried, and run again; a completed one refused (409); an unknown one (404); the schedule; no deploy key (401). |
| `test/all-targets/admin-panel.test.js` | Every | Signed out: the admin sign-in form, with a CSRF field; `/admin`, and the page the probe plugin adds to the panel, both redirected to it. It signs nobody in. |
| `test/all-targets/admin-sign-in.test.js` | Every | An unknown address and a wrong password, refused in the same words; the first administrator's sign-in, its session cookie, the dashboard, and the style guide. |
| `test/all-targets/admin-invites.test.js` | Every | An invite: its link shown once, the account it makes, that account's session and a second sign-in, and the spent invite refused. Another: one row with one `invite_id` in the list, revoked, and its link refused. |
| `test/all-targets/admin-sign-out.test.js` | Every | Where a signed-in user can sign out; a sign-out with no CSRF token, which signs nobody out; a sign-out, after which a copy of the session cookie opens nothing. |
| `test/all-targets/admin-navigation.test.js` | Every | User Invites and the probe plugin's page: in the navigation and the dashboard for a `developer`; in neither for an `editor`, who gets a 403 from both pages. The probe plugin's page, opened in the panel. |
| `test/all-targets/admin-csrf-sign-in.test.js` | Every | The sign-in and sign-up forms refuse a post with no token and with a malformed one (403), then accept the same form with its token. |
| `test/all-targets/admin-csrf-invites.test.js` | Every | Creating an invite with a missing, malformed, or changed token, with no CSRF cookie, and with a token bound to another cookie (403, and no invite made); a revoke with no token, which revokes nothing. |
| `test/all-targets/admin-csrf-lifecycle.test.js` | Every | A token's binding to its cookie, its lifetime, and its reuse from another tab. |
| `test/probe/*.test.js` | Every | The ten conformance suites, inside the target. |
| `test/local/server-shell.test.js` | `local` | A server process boots and answers; exits 0 on `SIGTERM`, at once with nothing in flight, and within 2 seconds of the response when a request was in flight on a keep-alive connection; drops a request and exits 0 on `SIGINT`; exits 1 when its port is taken; answers 500 and exits 1 after an unexpected error. |
| `test/local/boot-failures.test.js` | `local` | `production` with no `DEPLOY_KEY_HASH`, or a malformed one, exits non-zero, names the secret, and prints no value. `development` boots with neither a hash nor a `BUILD_ID`. |
| `test/local/build-id.test.js` | `local` | `production` with no `BUILD_ID` boots, answers 503 for a page twice, still answers discovery, and keeps running. |
| `test/local/persistence.test.js` | `local` | A published page still renders after the server is stopped and started again on the same data directory. |
| `test/local/page-cache.test.js` | `local` | Hyperview writes page cache entries to the key/value store only when `HYPERVIEW.usePageCache` is on. |
| `test/local/development.test.js` | `local` | A development server renders a page, a plugin's page, a public file, and the fingerprinted stylesheet from the working tree; shows the admin sign-in form with no `CSRF_TOKEN_SIGNING_SECRET`, and logs a warning; shows an edit on the next request, also one that keeps the file's size; answers the 500 problems page for a broken page while the others render. |
| `test/local/kixx-dev-publish.test.js` | `local` | The real `kixx-dev`, as a child process, against a server and a git repository of the test's own: `env create`; a dry run; a pre-stage of another build and of the running one; a content-only publish of an edited page; `release list`; a rollback with `release assign`, and the publish that puts the newer content back; the refusals with exit codes 15, 16, 17, 18, and 21; `release assign` refused for a Release the build never served; a wrong deploy key. See "The real CLI" below. |
| `test/local/kixx-dev-admin-migrations.test.js` | `local` | The real `kixx-dev admin migrations`, as a child process, against a server of a copy of the test app with an empty ledger: `env create`; the list; a dry run; real runs of both probe migrations, one over two batches; an applied migration refused without `--force` (exit 26) and run again with it; an undeclared id (exit 25). The deploy key shows up in no output. |
| `test/local/job-queue.test.js` | `local` | `SIGTERM` while a job runs: the server exits 0, and a second server on the same data directory shows that the job finished, in its first attempt, between the signal and the exit. |
| `test/local/kixx-dev-admin-jobs.test.js` | `local` | The real `kixx-dev admin jobs`, as a child process, against a server of a copy of the test app with an empty queue: the list, filtered and one page at a time; `--show`; `--schedules`; `--retry`, and the job's second run; a completed job refused (exit 34); an unknown id (exit 33). The deploy key shows up in no output. |
| `test/local/kixx-dev-media-upload.test.js` | `local` | The real `kixx-dev media upload`, as a child process, against a server of a copy of the test app with an empty media bucket: two images and an SVG in one run, which uploads the images and refuses the SVG (exit 32); both images served at the paths it printed; the same images again, with the same paths and nothing new stored. The deploy key shows up in no output. |
| `test/local/kixx-dev-add-remove.test.js` | `local` | The real `kixx-dev add` and `kixx-dev remove`, as child processes, against a copy of the built test app, with no server and no deploy key: `remove` of doc-store, object-store, and job-queue refused while another plugin depends on them (exit 30); `remove integration-probe`, which lists its Durable Object class; `remove job-queue`, which prints the entry that retires its class and leaves `cloudflare-config.jsonc` as it is; `remove admin`, which lists its two secrets; `remove doc-store`, which lists the config section and the D1 database name it leaves, and takes the Files routes with it while the media routes stay; `remove object-store`, which lists both buckets and says which is shared, and leaves no `plugins/` directory and no plugin in the lockfile; `add` of job-queue, object-store, and doc-store, which records the same files the build had, brings the Files routes back, and leaves `cloudflare-config.jsonc` as it is; a second `add`, which changes nothing; `remove` refused for an edited file (exit 31) and done with `--force`; `add admin`, which installs doc-store too and lists the two secrets; `remove doc-store` refused while admin is installed (exit 30); `add integration-probe` refused, because no payload carries it (exit 2). |
| `test/cloudflare/platform-checks.test.js` | `cloudflare` | Every platform check reports what the unit suite's fakes report. See "Platform Checks". |
| `test/cloudflare/kixx-dev-deploy.test.js` | `cloudflare` | The real `kixx-dev` deploys a throwaway environment on a Cloudflare account: a dry run; a first deploy; an image uploaded to the Worker and one sent with `kixx-dev media upload`, both served; a code deploy while a client polls the site and sees no 5xx; a content-only deploy; four refusals; a deploy after provision sets a missing secret; `deploy-key rotate`; a deploy that retires two Durable Object classes. See "Deploying on Cloudflare". |
| `test/cloudflare/kixx-dev-provision.test.js` | `cloudflare` | The real `kixx-dev` provisions a throwaway environment on a Cloudflare account; the result is checked through the Cloudflare API; its own R2 bucket and the shared media bucket among it; a second run creates nothing; provision sets a secret on the existing Worker; `secrets set` and `secrets rotate` set one from stdin; two refusals. See "Provisioning on Cloudflare". |

**The `local` tests start their own servers.** They don't use the server `run-local.js` started. Each starts the built test app (`test-app/build/`), or a copy of it in a temporary directory when it edits a file, on a free port, with its own data directory and deploy key, on the runtime the runner runs on: a Node.js run tests Node.js servers and a Deno run tests Deno servers. They register nothing on any other target. They need the build, which `run-local.js` makes; before a bare `run-tests.js --local`, run `node tools/build-test-app.js`. The drain test prints the time it measured from the held response to the exit.

**The real CLI.** `test/local/kixx-dev-publish.test.js` runs `devkit/kixx-dev.js` as a child process, on the runtime the runner runs on, the way a developer runs it: with `--json`, the project's directory as the last argument, and the deploy key in `KIXX_DEPLOY_KEY`. It is the one test of `kixx-dev` against a real server and a real git repository. The devkit's own tests hand it a canned server.

- **What it proves.** The commands work together against a server: `env create` records the site origin; `publish` pre-stages a build, publishes content to the running one, and is refused, each time with its own exit code, for a build with no Release (21), an untracked file (15), a commit that isn't pushed (16), a commit behind the live one (17), and a commit with other code (18); `release list` shows the Releases and the running build's Activations; `release assign` rolls the build back to a Release it served, naming the commit the build served it from and not the Release's first one, and refuses a Release the build never served without writing anything; a wrong deploy key is refused and printed nowhere.
- **Its project** is a copy of the built test app, made a git repository in a temporary directory. Its only remote is a bare repository in another temporary directory, so the test uses no network. The server runs the copy with production settings, with its data directory outside it.
- **It needs `git` on the `PATH`.** Git gets its commit identity and its config from the test, never from the machine, and does no background maintenance in the test's repositories.
- **Its fourteen steps run in order**, and each needs what the one before left: the commits, the Releases, and what the build serves. Each is a test of its own with at most two `kixx-dev` runs, to stay inside the 10 seconds a test gets. When a step fails, its error shows the exit code, the `--json` output, and the stderr of its last `kixx-dev` run, with any deploy key taken out, and the steps after it fail at once with a line that names it.
- **It leaves nothing behind.** It stops its server and removes its directories. It prints one line: how many times `kixx-dev` ran, and how long the slowest run took.
- **It runs only on the local target**, where the suite can start a server of its own.

**A rerun against the same running target passes.** A publish of content the store holds uploads nothing and assigns the same Release. The publishing test adds a file unique to the run, so each run makes a new Release. The pages test assigns the test app's content back before it looks for its extra page, and leaves the Release with the extra page assigned. The gate tests never write to the running build.

**What the gate tests leave behind.** Each run makes two build ids of its own, `gates-<time>-<random id>-1` and `-2`. The first is never assigned. The second keeps its build pointer and three Activations, and one Release with an extra page stays in the store. Nothing runs those builds, and nothing here removes them: the content store has no delete. On a deployed target they add up by one pointer a run until the operator clears the store.

**What the media and Files tests leave behind.** The five fixture images stay in the media bucket, by design, and a later run finds them there. The Files test deletes the File it made; a run that stops before that step leaves one File behind, which no other run sees.

**The rate-limit test** makes 21 wrong-key requests from an address it makes up and sends in `X-Forwarded-For`. The local target trusts that header (`TRUST_PROXY=true`), so the test limits no other test and no rerun. Cloudflare sets the client address itself, and so does a reverse proxy such as Caddy, which replaces a client's `X-Forwarded-For`. There the test limits your own address for wrong-key requests for up to 15 minutes, and the run's other wrong-key tests have already counted against it, so the test only requires that every answer before the 429 is 401 and that the 429 comes by the 21st failure. On `local` it requires exactly 20 answers of 401 and then the 429. It runs on `local` always, and on any other target only with `INTEGRATION_TESTS_RATE_LIMIT=1`. Run it last.

The other deploy key tests, the boot test, the migrations test, and the media test make about five failed attempts a run. On a target that doesn't trust `X-Forwarded-For` they count against your own address: more than four runs in 15 minutes reach the limit of 20, and those tests then get 429 until the window ends.

**Provisioning on Cloudflare.** `test/cloudflare/kixx-dev-provision.test.js` runs `devkit/kixx-dev.js` as a child process, on the runtime the runner runs on, against a real Cloudflare account. It provisions a throwaway environment and deploys nothing, so it needs no deployed test app. To run it alone:

```
node test-app/run-tests.js --cloudflare test-app/test/cloudflare/kixx-dev-provision.test.js
```

- **Its project** is a copy of the built test app in a temporary directory. The copy's `app/app.json` declares a required secret `INTEGRATION_TEST_REQUIRED_SECRET` and an optional one `INTEGRATION_TEST_SECRET`, `kixx-dev generate` writes them into `example.env.secrets`, and `kixx-dev env create it-<run id>` adds the environment (with `--origin https://it-<run id>.<zone>` when a zone is given). The run id is made of lowercase letters and digits, so the Worker is `kixx-test-app-it-<run id>`, its namespaces `kixx-test-app-it-<run id>-key-value-store` and `-content-store`, its D1 database `kixx-test-app-it-<run id>-document-store`, and its R2 bucket `kixx-test-app-it-<run id>-files`. The copy installs doc-store and object-store, so `env create` writes a `DOCUMENT_STORE` block naming that database and an `OBJECT_STORE` block naming that bucket and the shared one, `kixx-test-app-media`, into the environment it adds to the copy's `cloudflare-config.jsonc`, and the test checks both blocks.
- **`kixx-dev` gets** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the two variables, no `KIXX_DEPLOY_KEY`, and a stdin that is not a terminal, so it never prompts. Secret values come from the copy's `.env.it-<run id>.secrets` or from stdin, never from an argument. The file also holds a value for `CSRF_TOKEN_SIGNING_SECRET`, which the admin plugin requires.
- **What it proves.** Provision creates the Worker (the placeholder), both KV namespaces, `DEPLOY_KEY_HASH` with a key it generates and saves in the copy's `.kixx/secrets.json`, the two required secrets from the secrets file, workers.dev, the D1 database, and the run's R2 bucket, creates the shared media bucket or finds it there, and records the namespace ids, the database id, and the site origin (or attaches the custom domain), and nothing for a bucket; the account id is already recorded in the test app's config, and provision leaves it as it is, warning when the run's account is another; it reports all three Durable Object classes as pending. The Cloudflare API shows the same. A second run verifies everything, writes no file, and makes no version. After a second required secret is declared, provision sets it on the existing Worker in one write, and reports the two earlier ones' values in the file as unused. `secrets set` adds the optional secret from stdin, and `secrets rotate` replaces it. `secrets set` refuses `DEPLOY_KEY_HASH` and an undeclared name. No secret value, deploy key, or token is in anything `kixx-dev` prints.
- **What it prints.** Each `kixx-dev` run's duration, and whether each secret write put its new version live (`deployed`): Cloudflare doesn't document it. When provision's write leaves the new version undeployed, `secrets set` is expected to be refused with exit `22`, which is printed, and `secrets rotate` isn't run.
- **Its steps run in order**, as in "The real CLI", each with at most two `kixx-dev` runs; a failed step stops the ones after it, and its error shows its last run with every secret and the account id taken out.
- **It cleans up after itself.** At the end, through `test/test-helpers/cloudflare-api.js`, it deletes the custom domain, the Worker, the two KV namespaces, the D1 database, and the run's R2 bucket, each found by the run's own names, so a run that failed half way is cleaned up too. Whatever it couldn't delete is printed by name and fails the block; delete those in the dashboard. It removes its temporary directory. It touches no other Worker, namespace, database, bucket, or domain.
- **It keeps the shared media bucket.** Every environment of the test app shares `kixx-test-app-media`, so the clean-up refuses that name, whatever else it is asked to delete, and the test checks at the end that the bucket is still there.

**Deploying on Cloudflare.** `test/cloudflare/kixx-dev-deploy.test.js` runs `devkit/kixx-dev.js` as a child process, on the runtime the runner runs on, against a real Cloudflare account. It provisions and deploys a throwaway environment of its own, so it needs no deployed test app. **It is the operator's to run**: no agent runs it, and CI doesn't. To run it alone:

```
node test-app/run-tests.js --cloudflare test-app/test/cloudflare/kixx-dev-deploy.test.js
```

- **It needs** `INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN` and `INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID`, `git` on the `PATH`, and the build (`node tools/build-test-app.js`). It uses no zone, and not the test app's deploy key: provision makes one for the run.
- **Its project** is a copy of the built test app, made a git repository in a temporary directory whose only remote is a bare repository in another. The environment is `it-<run id>` on `main`, the Worker `kixx-test-app-it-<run id>`, its namespaces `kixx-test-app-it-<run id>-key-value-store` and `-content-store`, its D1 database `kixx-test-app-it-<run id>-document-store`, and its R2 bucket `kixx-test-app-it-<run id>-files`, the last two named in the copy's `cloudflare-config.jsonc` before provision runs, beside the shared `kixx-test-app-media`. Its site origin is the Worker's workers.dev address.
- **A deploy spans steps.** Every test gets 10 seconds, and a deploy bundles several hundred modules and may upload content. So one step starts `kixx-dev deploy` without waiting, twelve steps wait for it up to 8 seconds each and pass either way, and one requires that it has ended and checks its `--json` data. `kixx-dev` itself is killed after 120 seconds. A dry run and a refusal that comes after the bundle get four wait steps. So the file reports about a hundred tests, most of them waits that pass at once when the run has already ended.
- **What it proves, in order.** A dry run of the first deploy reports `code-first` and writes nothing. The first deploy uploads the code first, creates all three Durable Object classes, carries `DEPLOY_KEY_HASH` over, and publishes; the home page then answers 200, discovery reports the new build, and the plugin's route answers. The Worker then takes a fixture image with the run's deploy key and serves it at its `/media/` path, which shows the media bucket is bound, and `kixx-dev media upload` sends a second one. A code deploy (`mode: code`) runs while a client polls the home page and discovery about four times a second: **no answer in the whole poll may be a 5xx**, the first build must be seen before the second, and the poll goes on until the second has answered ten times in a row. A content-only deploy (`mode: content`) uploads nothing, leaves the Worker's version as it was, and shows the edit. Refused, each with the Worker's version unchanged: a dirty tree (15), a commit that isn't pushed (16), `--build-id` of the running build (2), and a commit that declares a secret the Worker lacks (2, naming the secret and `kixx-dev cloudflare provision`). After provision sets that secret, the deploy goes through and carries it over. `deploy-key rotate` replaces the key in the copy's `.kixx/secrets.json`; the old key is then refused with 401, the new one passes, and `kixx-dev release list` reads the new one from the file. Last, `kixx-dev remove` takes integration-probe and job-queue out of the copy, both classes go in `deletedDurableObjects` in the run's own environment, and the deploy reports them deleted; Cloudflare's API then lists only the content store's class for the Worker, and the site still serves its pages.
- **It waits between deploys.** After a deploy that uploaded code, it waits until discovery has reported the new build five times in a row before the next deploy starts: `deploy` refuses while the site reports another build than the Worker serves.
- **What it prints.** Each `kixx-dev` run's duration; whether provision's secret write was put live; and, for the code deploy, how many requests the poll made, how many got a 5xx or no answer, and for how long both builds answered: the measured propagation overlap. A request that got no answer at all is counted and printed, and doesn't fail the run.
- **What it does not cover:** exit 17 and `--force --reason` (the local publish test covers them, and `deploy` shares that code); exit 24 and Cloudflare's upload refusals (they need a broken platform state; the devkit's unit tests cover them); a deploy that changes the Publishing API protocol (no second protocol exists).
- **It takes several minutes**, mostly waiting: up to about ten, and less when the deploys are quick.
- **It cleans up after itself**, also after a failed step: it stops its poller and any `kixx-dev` still running, deletes the Worker, the two KV namespaces, the D1 database, and the run's own R2 bucket through `test/test-helpers/cloudflare-api.js`, each found by the run's own names, and removes its temporary directories. The clean-up refuses any name that isn't the run's own, and refuses `kixx-test-app-media` outright. The test writes nothing to the run's own bucket, because Cloudflare doesn't delete a bucket that holds an object. Its two images stay in the shared one. Whatever it couldn't delete is printed by name and fails the block.
- **If the run is killed,** nothing is cleaned up. Delete the `kixx-test-app-it-<run id>` Worker, its two namespaces, its database, and its `kixx-test-app-it-<run id>-files` bucket in the Cloudflare dashboard. Every throwaway resource of this test and of the provisioning test starts with `kixx-test-app-it-`. **Never delete `kixx-test-app-media`**: it holds the media of every environment of the test app.
- No secret value, deploy key, or token is in anything it prints, and its steps stop at the first failure, as in "The real CLI".

## The Cloudflare Target

The Cloudflare target is the `kixx-test-app` Worker on the operator's test account, at `https://kixx-test-app.kixx.workers.dev/`. Two scripts look after it. **The operator runs them. Agents and tests never do**: their logic is in `lib/deploy-test-app.js` and `lib/clear-test-app.js`, which the unit suite runs with a `spawn` that starts only git and a Cloudflare client that sends nothing (`test/test-app/lib/`).

Both read the Cloudflare API token from `INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN`, and take the account from `INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID` when it is set. Neither prints a secret or passes one as an argument. Your own `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `KIXX_DEPLOY_KEY` are never used.

### Deploying the test app

```
node tools/build-test-app.js
node test-app/deploy-cloudflare.js [--dry-run] [--force --reason <text>] [--build-id <id>] [--allow-downtime] [--json]
```

`deploy-cloudflare.js` deploys the build with the real `kixx-dev deploy -e production`, the way a project is deployed. It also needs the test app's deploy key in `INTEGRATION_TESTS_DEPLOY_KEY`. It does not build. Deno runs it too (`deno run -A`), and then runs `kixx-dev` on Deno.

`kixx-dev deploy` deploys a pushed commit, and refuses one that doesn't contain the commit the site serves. So the script keeps a git repository between runs, in `test-app/deployed/` (git-ignored, never linted): `cloudflare/` is the working repository and `cloudflare-origin.git` its bare `origin`. Each run:

1. Stops, naming the variable, when the token or the deploy key is missing, and stops when there is no build.
2. Makes the kept repository if neither folder exists. If only one exists, or the two are not as the script made them, it stops and says what to delete.
3. Replaces the working tree with the build, and records the site origin for `production` in its `.kixx/config.json`. Git-ignored files of the run before (`.kixx/secrets.json`, `cloudflare-config.generated.js`) are removed.
4. Commits, on top of the previous commit, when anything changed, and pushes to the bare `origin`. Nothing leaves this machine.
5. Runs `kixx-dev deploy -e production`, with its own arguments passed on and the kept repository as the project, giving it the token as `CLOUDFLARE_API_TOKEN` and the deploy key as `KIXX_DEPLOY_KEY`, in its environment only.

It prints the kept repository's path and the commit it deploys. `kixx-dev` writes to the terminal itself, and the script's exit code is `kixx-dev`'s. It refuses `-e` and `--environment`.

An unchanged build makes no commit and still runs `kixx-dev deploy`, which then publishes content only or finds nothing to do. `--force --reason "<why>"` is needed only when `test-app/deployed/` was deleted while the site still serves a commit from it: the new history doesn't contain that commit.

**The first time,** and after clearing: the Worker must exist before a deploy, and `kixx-dev cloudflare provision` creates it. Provision runs in the kept repository, so make that first. A dry run does: it makes the repository and commits the build, and `kixx-dev` then stops because there is no Worker.

```
node tools/build-test-app.js
node test-app/deploy-cloudflare.js --dry-run
export CLOUDFLARE_API_TOKEN=$INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN KIXX_DEPLOY_KEY=$INTEGRATION_TESTS_DEPLOY_KEY
node devkit/kixx-dev.js cloudflare provision -e production test-app/deployed/cloudflare
# When it created the database: copy its databaseId into test-app/cloudflare-config.jsonc, then build again.
node tools/build-test-app.js
node test-app/deploy-cloudflare.js
```

Provision adopts both KV namespaces by the ids the config records, sets `DEPLOY_KEY_HASH` from your key, and asks for the value of `CSRF_TOKEN_SIGNING_SECRET`. Set `ADMIN_BOOTSTRAP_TOKEN` after it, as "The First Administrator" says. The first time with doc-store installed, it creates the D1 database `kixx-test-app-document-store` and records its id in the kept repository's `cloudflare-config.jsonc`; copy that `databaseId` into `test-app/cloudflare-config.jsonc` and commit it, so the next build carries it. Deploy refuses a D1 database with no id. It also creates the buckets `kixx-test-app-files` and `kixx-test-app-media`, or finds them there, and records nothing for them.

### Clearing the target

```
node test-app/clear-cloudflare.js --yes
```

`clear-cloudflare.js` deletes the `kixx-test-app` Worker, with its Durable Object namespaces, and every key of the two KV namespaces `test-app/cloudflare-config.jsonc` records for `production`. It is how the instances and keys a probe run leaves are removed.

It doesn't touch the R2 buckets. The object store tests' objects can be emptied out of `kixx-test-app-files` in the dashboard; `kixx-test-app-media` stays as it is.

It doesn't touch the D1 database. The doc-store tests need no clearing: the engine tests use a document type of their own each, the database tests drop the tables they make, and the migrations test starts from whatever an earlier run left and re-runs with `force`. So the rows they leave affect no later run.

- **It keeps** the two namespaces and their ids, so the config needs no change, and `test-app/deployed/`.
- **It deletes nothing without `--yes`**, and takes no other argument.
- **It touches nothing else.** It refuses, before any request, unless the config names the Worker `kixx-test-app`, the namespaces `kixx-test-app-key-value-store` and `kixx-test-app-content-store`, and a 32-character hex id for each, and when the account variable names another account than the config. Then it reads both namespaces and refuses, before any delete, unless each id has the recorded title on Cloudflare.
- **It prints** whether the Worker was deleted or already gone, and how many keys it deleted from each namespace. Workers KV lists keys from a copy that can lag, so a key written in the last minute may be missed: run it again.
- **A failed request stops it.** The lines before say what was done, and running it again is safe.

Afterwards provision and deploy as in "The first time" above, without the dry run when `test-app/deployed/` is still there. That deploy is a first deploy again: the content store's Durable Object went with the Worker, so the site records no live commit and `--force` isn't needed.

## Platform Checks

The unit suite's fakes of Workers KV and Durable Object storage (`test/fakes/`) guess where Cloudflare's documentation is silent, and take the stricter reading. A platform check asks the platform. Each runs one call against a real binding, inside the Worker, and answers what happened as data, an observation: `{ outcome: 'resolved', value }` or `{ outcome: 'rejected', errorName, message }`. A check never asserts.

- The checks are in `integration-probe/adapters/cloudflare/lib/platform-checks.js` (Workers KV and the environment) and `integration-probe-sql-store-core.js` (`sql.exec`, inside the plugin's Durable Object).
- `integration-probe/lib/platform-expectations.js` holds what each check should report, written from what the fakes do today, and `comparePlatformObservation(name, observation)`.
- The unit suite runs every check against the fakes and compares (`test/test-app/integration-probe/platform-checks.test.js`). `test/cloudflare/platform-checks.test.js` runs every check through the route on Cloudflare and compares with the same module, and prints each observation.

So a failing check on Cloudflare names a fake that differs from the platform. Fix the fake, then the expectation, and pin the difference with a unit test.

| Check | Asks | The fakes say | Documented |
|---|---|---|---|
| `kv-put-array-buffer-view` | Does `put` take a typed array, and store only its window on the buffer? | Yes: the view's bytes | No |
| `kv-get-empty-array` | `get([])` | Rejects | No |
| `kv-put-expiration-and-ttl` | A `put` with both `expiration` and `expirationTtl` | Stores it, expiring at the sooner | No |
| `kv-put-expiration-under-60-seconds` | An `expiration` a whole second, 59 to 60 seconds away | Rejects | Yes, but not how exactly it counts |
| `kv-put-expiration-30-seconds` | An `expiration` 30 seconds away | Rejects | Yes |
| `kv-put-twice-within-a-second` | A second `put` to one key at once | Rejects with `KV PUT failed: 429 Too Many Requests` | Yes |
| `environment-bindings` | Does the environment `fetch()` gets hold the names the module-scope `env` held at boot? Names only. | The same names | No |
| `sql-too-few-bindings` | Two placeholders, one binding | Rejects with `Wrong number of parameter bindings for SQL query.` | No |
| `sql-unsupported-binding-type` | A boolean binding | Rejects | No |
| `sql-blob-2000001-bytes`, `-4194304-`, `-8000000-`, `-8388609-` | A row holding a BLOB of that size | Rejects with `SQLITE_TOOBIG`: the fake's limit is 2,000,000 bytes | The limits page gives 8 MB |
| `sql-transaction-rollback` | Does `transactionSync` roll back when its callback throws? | Yes | Yes |

Seven checks are measurements: the four row-limit checks, `kv-put-expiration-under-60-seconds`, `kv-put-twice-within-a-second`, and `sql-unsupported-binding-type`. The fake is stricter than the platform on purpose, so an answer the platform gives that the fake wouldn't doesn't fail the test: its observation is printed to record. For the row limits, the largest size accepted is the measurement. The 59-to-60-second expiration is answered by timing (Cloudflare rejected it once and stored it once), so `kv-put-expiration-30-seconds` is the check that holds the platform to the rule.

**What a run leaves behind.** Every key a check writes carries a 30 to 120 second expiration, so none stays. The `sql.exec` checks share one Durable Object instance, `integration-probe-platform-checks`, with one empty table. A check removes the rows it wrote.

## Writing an Integration Test

- Put it in `test-app/test/`, named `*.test.js`. It uses `kixx-test` and `kixx-assert`, like a unit test.
- A test that is the same on every target goes in `test/all-targets/`. A test for one target goes in `test/local/` or `test/cloudflare/`, and registers its block with `describeOnTarget([ 'local' ], name, fn)`, which registers nothing on any other target or on one given by URL.
- A test that needs a server of its own starts it with `startLocalServer()` from `test/test-helpers/local-server.js`, and closes it in a `finally` or an `after`. Keep such a block flat: kixx-test runs a block's `after` before its child blocks.
- Every test file is imported into one process, in path order. Don't depend on that order.
- Drive the target over HTTP, from `getBaseUrl()`.
- Run a command line tool, such as `kixx-dev` or git, with `runCommand()` from `test/test-helpers/run-command.js`. A run that can pass a test's 10 seconds is started with `startRun()` of `test/test-helpers/kixx-dev-session.js` and read in a later test. Give the child a secret in its environment, never as an argument.
- Touch only the test app's own resources.
- Take credentials from the environment, never from a tracked file. Never print one, and never put one in an assertion message.

The Testing Guide's rule decides whether a test belongs here: it does if it needs a real platform, a running or deployed app, credentials, or the network.

## The Probe

Some questions can't be asked through a target's public routes. Does the key/value adapter keep its port's contract on real Workers KV? Does `formatDate` give the same strings on this runtime's locale data?

The probe answers them by running a shared conformance suite inside the target, against the bindings and runtime the target really has. They are the same suites the unit suite runs against fakes, so a fake that differs from its platform shows up as a failing test.

The probe has three modules, and none of them imports a package or a platform module:

- `probe/probe-handler.js` is a request handler the test app mounts. Its header comment is the protocol reference.
- `probe/probe-client.js` is what an integration test uses.
- `probe/probe-suites.js` lists the suites: `content-compiler`, `content-store`, `doc-store-database`, `doc-store-engine`, `format-date`, `job-queue`, `key-value-store`, `logger-writer`, `object-store`, and `server-request`.

### The Protocol

The client asks for a suite's tests, then runs one test per request. One test per request keeps each request inside a Worker's limits.

```
GET <probe URL>?suite=<name>
    200 { suite, tests }

POST <probe URL> { suite, path }
    200 { suite, path, status: 'passed' }
    200 { suite, path, status: 'failed', error: { name, message, code? } }
```

`tests` is a list of paths. A path is the names from the suite's outermost `describe` down to the `it`, as an array of strings. A failed test is still a 200.

Any other answer is `{ error: { name, message } }`: a 400 for a malformed request, a 401 for an unauthorized one, and a 404 for an unknown suite, an unknown path, or a suite the target has no factory for.

A failed test's error carries only its `name`, its `message`, and its `code` when that is a string, each cut to a fixed length. No stack or other property leaves the target.

### Mounting It

The test app's plugin mounts it this way, in `test-app/integration-probe/routes.js`:

```javascript
import { createProbeHandler } from './probe/probe-handler.js';
import { BUILT_IN_FACTORIES, PROBE_SUITES } from './probe/probe-suites.js';

const probeHandler = createProbeHandler({
    suites: PROBE_SUITES,
    factories: { ...BUILT_IN_FACTORIES, ...portFactories },
    authorize,
});
```

- Mount the handler on a route that accepts `GET` and `POST`.
- `authorize(context, request)` must return exactly `true` to let a request through. Anything else, or a throw, is a 401. The handler can't be created without it.
- `factories` maps a suite's name to a function that takes the request's `context` and returns the suite's factory. `BUILT_IN_FACTORIES` covers `content-compiler` and `format-date`. The app supplies one for each port suite, built over its own bindings. A suite with no factory can be listed but not run.
- A factory builder runs on every run request, before the test is looked up. So it only returns a function, and touches storage inside it.
- The plugin authorizes with `verifyDeployKey()`, and also puts `requireDeployKey` on the mount. A request without the key is refused at the mount, with a 401 and the code `DeployKeyRequired`.

### Using It in a Test

```javascript
import { describe } from 'kixx-test';
import { createProbeClient, describeProbeSuite } from '../probe/probe-client.js';
import { getBaseUrl, getDeployKey } from './test-helpers/target.js';

const client = createProbeClient({
    url: `${ getBaseUrl() }/path/the/probe/is/mounted/at`,
    deployKey: getDeployKey(),
});

// The tests must be known before they can be registered, so list them
// while the file is imported.
const tests = await client.listTests('key-value-store');

describeProbeSuite(describe, { client, suite: 'key-value-store', tests });
```

`describeProbeSuite()` registers one local test for each remote test, so the runner reports each on its own. A remote failure fails the local test with the remote error's name, message, and code.

The client sends the deploy key as a bearer token, to the probe's URL only. It follows no redirect, and no error it throws carries the key. An answer that isn't the probe's is an error named `ProbeRequestError`, never a passed test.

To add a suite, import it in `probe/probe-suites.js` and add it to `PROBE_SUITES`. The rules a suite must follow to run inside a target are in `test/README.md`, under "Shared Conformance Suites".
