Job Queue
=========

The job-queue plugin: a durable queue of background jobs, run as soon as possible, at a later time, or on a recurring schedule. It runs in the server process over SQLite on Node.js and Deno, and in a Durable Object on Cloudflare. Your app code is the same on both. It needs no other plugin.

**Declared jobs run only where this plugin is installed. In a project without it, the jobs an app or a plugin declares, schedules included, never run, and nothing reports it: no error and no warning.** A plugin whose jobs must run lists `job-queue` in the `dependencies` of its `plugin.json`.

It registers one service, `JobQueue`, with five operations: `enqueue`, `get`, `list`, `retry`, and `listSchedules`. `docs/jobs.md` is the guide to declaring, writing, and enqueueing jobs.

It also mounts the jobs endpoints of the Admin API at `/admin-api/v1/jobs`. See "Operating" below.

App code reaches the queue with `context.getService('JobQueue')`. The plugin has no `mod.js`: a job module imports nothing from it.

Installing
----------

```
kixx-dev add job-queue
```

It copies the plugin into your project's `plugins/job-queue/`, rewrites the generated files, and records the plugin in `kixx.lock.json`. It changes no config file: every setting has a default. See `usage-docs/kixx-dev/add.md`.

`kixx-dev remove job-queue` takes the plugin's code out again. Recorded jobs stay where they are. On Cloudflare, each environment that was deployed with the plugin needs one entry in its config before it can be deployed again, and that entry deletes the jobs: `remove` prints it. See `usage-docs/kixx-dev/remove.md`.

Configuration
-------------

One config key, `JOB_QUEUE`. The plugin declares no secret. To change a setting, put it in an environment's section of `node-config.jsonc` or `cloudflare-config.jsonc`. The app checks every setting at startup, and a failure names its path.

| Setting | Target | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | both | `true` | `false` records jobs but never runs them. |
| `concurrency` | both | `4` | The most jobs that run at once. |
| `retention.completedMaxAgeDays` | both | `7` | Completed jobs older than this are deleted. A whole number. |
| `retention.failedMaxAgeDays` | both | `30` | Failed jobs older than this are deleted. A whole number. |
| `path` | Node.js and Deno | `data/job-queue.sqlite` | The SQLite file. |
| `pollIntervalSeconds` | Node.js and Deno | `1` | How long the queue waits before it looks for due jobs again, when it is idle or has a free slot. |
| `drainTimeoutSeconds` | Node.js and Deno | `8` | The longest a shutdown waits for running jobs. At most 8, so that it fits inside the server's own 10-second shutdown limit. |
| `softDeadlineSeconds` | Cloudflare | `20` | How long one alarm starts new jobs before it hands over to the next alarm. At most 120. |
| `durableObject.bindingName` | Cloudflare | `JOB_QUEUE_DURABLE_OBJECT` | The binding of the `JobQueueStore` class. |

Platforms
---------

**On Node.js and Deno** a loop runs in the server process. It starts once the server is listening, and stops as soon as a shutdown begins: it takes no more jobs, and waits for the running ones. A job still running after `drainTimeoutSeconds` is retried once its lease expires. Nothing opens the database before the queue starts or is first used, so `kixx-dev routes` and `kixx-dev render` don't touch it.

**On Cloudflare** one Durable Object, of the class `JobQueueStore`, holds every job and schedule. It runs jobs inside its `alarm()`, and sets the next alarm itself. `kixx-dev deploy` creates the class.

### How schedules start on Cloudflare

A deploy doesn't create the Durable Object, and a schedule can't start before it exists. So the plugin calls it once from each isolate, after the isolate's first request, without delaying the response (the `wake()` hook in `plugins/README.md`). The object then reads the declared schedules and sets its first alarm. From there it needs no more requests. If it ever loses its alarm, the same call sets one again.

**A site that gets no requests after its first deploy with the plugin never starts its schedules.** Open any page once to start them. Do the same after a deploy that changes a schedule, so that the object reads the new one.

Operating
---------

The holder of the app's deploy key can list jobs and schedules, read one job, and retry a failed one:

```
kixx-dev admin jobs -e production --status failed
kixx-dev admin jobs -e production --show <id>
kixx-dev admin jobs -e production --retry <id>
kixx-dev admin jobs -e production --schedules
```

The command is in `usage-docs/kixx-dev/admin.md`, and the endpoints it calls are in `usage-docs/kixx-app/admin-api.md`. Every endpoint takes the deploy key, and nothing else. A job's payload and its last error, stack included, are in the answers.

Layout
------

```
plugins/job-queue/
├── plugin.json, plugin.js           the manifest; checks the declared jobs at boot
├── routes.js                        the jobs endpoints, behind the deploy key
├── docs/jobs.md                     the guide to jobs
├── lib/                             what both platforms share
│   ├── job-queue-interface.js       the contract every adapter meets
│   ├── declared-jobs.js             builds the registry from the declared job modules
│   ├── job-registry.js, cron.js     checks a job's settings and its schedule
│   ├── job-state-store.js           the SQL schema, and every change of a job's state
│   ├── job-runner.js                runs due jobs, with slots, timeouts, and retries
│   ├── request-handlers/            what each endpoint does
│   └── ...
└── adapters/
    ├── node/                        the loop over node:sqlite
    └── cloudflare/                  the service, and the Durable Object with its alarm
```

A Durable Object is built by the runtime, which gives it no logger, config, or jobs. It reads them from `adapters/cloudflare/lib/job-queue-host.js`, which the plugin fills when the app boots in the same isolate.

Tests
-----

The tests mirror this directory under `test/plugins/job-queue/`. One contract suite, `test/plugins/job-queue/lib/job-queue-conformance.js`, runs against both adapters. The tests move a clock and fire timers by hand, and never wait. `test/skeleton/job-queue-project.test.js` boots a project that has this plugin, with and without jobs, and asks its endpoints for every answer. The integration suite runs the contract suite, a delayed job, a timeout, a shutdown, and the endpoints on real platforms (`test-app/README.md`).

```
node run-tests.js test/plugins/job-queue
deno run -A run-tests.js test/plugins/job-queue
```
