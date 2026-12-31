# Background Jobs

A durable job queue. Enqueue a job by name to run now or later, or give it a UTC cron schedule.

**Declared jobs run only where the job-queue plugin is installed. In a project without it, declared jobs, schedules included, never run, and nothing reports it: no error and no warning.** Install it with `kixx-dev add job-queue`. A plugin whose jobs must run lists `job-queue` in the `dependencies` of its `plugin.json`.

```js
const queue = context.getService('JobQueue');

await queue.enqueue(context, 'expire-invite', { inviteId }, {
    runAt: '2027-10-01T09:00:00Z', // or delaySeconds: 300, never both; omit both for "now"
    key: `expire-invite:${ inviteId }`, // optional dedupe key
});
```

The contract is `lib/job-queue-interface.js`. Configuration and platforms are in the plugin's `README.md`.

## Declaring a job

List the job in `app/app.json`, or in a plugin's `plugin.json`, and run `kixx-dev generate`:

```json
{
    "jobs": [
        { "name": "expire-invite", "module": "./jobs/expire-invite.js" }
    ]
}
```

`name` is lowercase words joined by hyphens, and unique across the project. `module` is relative to the manifest. The module's exports are the job:

```js
// app/jobs/expire-invite.js
export const description = 'Expires an unused invite.'; // required; for operators

export const maxAttempts = 5;                 // default 5
export const timeoutSeconds = 60;             // default 60
export const schedule = { cron: '0 3 * * *' }; // optional; UTC only

export async function handler(context, job) {} // required
```

Every job module is checked at boot. An invalid export, or one not listed here, fails the boot with a message that names the job and who declared it.

## Handlers

```js
export async function handler(context, job) {}
```

`job` is `{ id, name, payload, attempt, maxAttempts, scheduledFor, signal }`. `context` has the app's services and collections, a logger that stamps each entry with `jobId` and `jobName`, and no request or user.

- Put business rules in Transaction Scripts. A handler may call a service directly when it owns the whole operation.
- **Delivery is at least once. Handlers MUST be idempotent.** Guard side effects with `job.id` (the same on every attempt) and `job.attempt`. The queue can't prevent duplicate external effects.
- There is no `cancel`. Check the current state again, and do nothing when the job is obsolete. A recurring run can compare `scheduledFor` (the time it was due) to now to see that it is late.
- `signal` aborts at `timeoutSeconds`. Nothing stops the handler, so pass the signal to long calls. Catch the abort and throw an `OperationalError` to have the job retried: an abort error that leaves the handler counts as an unexpected error.
- **A job must fit inside one Cloudflare invocation.** Split long work into chained jobs: enqueue the next from the handler.

## Enqueueing

- Enqueue *after* the domain write. No transaction covers both a document store and the queue. For critical work, record the intent on the domain record and have a recurring job enqueue anything left behind.
- `key` dedupes among *active* jobs: enqueueing the key of a pending or running job returns that job with `created: false`. The key is free again once the job finishes.
- The payload must be JSON-serializable and at most 128 KB serialized (`PayloadTooLargeError`). An undeclared name is an assertion failure.
- An enqueue and a read from another process have no guaranteed order.

## Schedules

5-field cron, evaluated in **UTC only**: `*`, lists, ranges, steps (`*/15`, `1-5`, `0,30`). No names, `@` macros, `L`/`W`/`#`, or seconds. When day-of-month and day-of-week are both restricted, either may match (standard cron).

- Missed occurrences run **once** (the most recent missed time), then the schedule resumes.
- A schedule has at most one active occurrence. One that comes due while the previous is still active is skipped and logged.
- The queue reads the declared schedules when it starts. Removing a job removes its schedule. No API changes a schedule at run time.
- On Cloudflare, schedules start after the first request that follows a deploy. A site that gets no requests never starts them. See the plugin's `README.md`.

## Errors and retries

See `docs/server-error-handling.md` in the Kixx repository.

- Expected error (`error.expected === true`): recorded, then retried with backoff if `error.retryable` is `true`, else the job fails. `retryable` defaults to `true` for `OperationalError` and `false` for other expected classes. It is a plain property, not a constructor option: `Object.assign(error, { retryable: false })`.
- Unexpected error: the job fails without retry and is logged. A Node.js or Deno server then shuts down gracefully with exit code 1. The Durable Object stops starting jobs until its next alarm.
- Backoff: exponential with full jitter from 10 s, capped at 1 h. A run that outlives its lease (`timeoutSeconds` + 30 s) counts as a failed attempt.
- A recorded job whose name is no longer declared fails with `UnknownJob`.

## Operating

- Finished jobs are deleted by age: completed after 7 days, failed after 30 (`JOB_QUEUE.retention`). Active jobs never are.
- `JOB_QUEUE.enabled: false` records jobs without running them.
- `JOB_QUEUE.concurrency` caps the jobs that run at once.
- **Node.js and Deno:** an idle queue looks for due jobs every `JOB_QUEUE.pollIntervalSeconds`, so a new job can wait that long to start.
- **Cloudflare:** each alarm stops starting jobs after `JOB_QUEUE.softDeadlineSeconds` and sets the next. For CPU-heavy jobs raise `WORKER_VERSION.limits.cpu_ms` in `cloudflare-config.jsonc` (30 s by default).

## Testing

A handler is a plain function. Call it with a context and a job of your own:

```js
await handler(context, { id: 'job-1', name: 'expire-invite', payload: { inviteId }, attempt: 1, signal: new AbortController().signal });
```
