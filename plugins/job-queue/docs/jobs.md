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
export const timeoutSeconds = 60;             // default 60, at most 600
export const schedule = { cron: '0 3 * * *' }; // optional; UTC only

export async function handler(context, job) {} // required
```

Every job module is checked at boot. An invalid export, one not listed here, or a schedule that never occurs (`0 0 31 2 *`) fails the boot with a message that names the job and who declared it.

## Handlers

```js
export async function handler(context, job) {}
```

`job` is `{ id, name, payload, attempt, maxAttempts, scheduledFor, signal }`. `context` has the app's services and collections, a logger that stamps each entry with `jobId` and `jobName`, and no request or user.

- Put business rules in Transaction Scripts. A handler may call a service directly when it owns the whole operation.
- **Delivery is at least once. Handlers MUST be idempotent.** Guard side effects with `job.id` (the same on every attempt) and `job.attempt`. The queue can't prevent duplicate external effects.
- There is no `cancel`. Check the current state again, and do nothing when the job is obsolete. A recurring run can compare `scheduledFor` (the time it was due) to now to see that it is late.
- `signal` aborts at `timeoutSeconds`. Nothing stops the handler, so pass the signal to long calls, and let the abort error leave the handler. See "Timeouts" below.
- **A job must fit inside one Cloudflare invocation.** Split long work into chained jobs: enqueue the next from the handler. Once an alarm is past `JOB_QUEUE.softDeadlineSeconds`, no other job starts until its running jobs end, so one long job holds up the whole queue.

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
- Backoff: exponential with full jitter from 10 s, capped at 1 h.
- A recorded job whose name is no longer declared fails with `UnknownJob`.
- `lastError` keeps the first 200 characters of an error's name, 2,000 of its message, and 8,000 of its stack.

### Timeouts

A timeout is a failed attempt, and is retried while attempts remain. It is recorded as `JobTimeoutError`, with the original stack. Once `signal` has aborted, a failure is a timeout when the error is the signal's reason, is named `AbortError` or `TimeoutError`, or has the reason among its causes.

- An expected error keeps its own class and its own `retryable`. Wrap the abort in an `OperationalError` with `retryable` set to `false` to give up instead of trying again.
- Any other error, such as a `TypeError` thrown while cleaning up, is still an unexpected error.
- An `AbortError` or `TimeoutError` thrown *before* `signal` aborts is not a job timeout. It comes from a limit the handler set itself, such as `AbortSignal.timeout(5000)` on one request, and is an unexpected error. Catch it and throw an `OperationalError` to have the job retried.

A handler that ignores the signal loses its lease 30 seconds after the timeout. That counts as a failed attempt too (`LeaseExpiredError`): the queue logs an error, gives the slot to other work, and tries the job again. The old handler may still be running then, and whatever it returns or throws is only logged.

## Operating

- With the app's deploy key, `kixx-dev admin jobs -e <environment>` lists the jobs, newest first. `--status failed` lists the failed ones, `--show <id>` prints one with its last error, `--retry <id>` queues a failed job again from its first attempt, and `--schedules` lists the schedules with their next run. The same is at `/admin-api/v1/jobs` over HTTP.
- A payload and an error's message and stack are shown to whoever holds the deploy key. Put no secret in them.
- Finished jobs are deleted by age: completed after 7 days, failed after 30 (`JOB_QUEUE.retention`). Active jobs never are.
- `JOB_QUEUE.enabled: false` records jobs without running them.
- `JOB_QUEUE.concurrency` caps the jobs that run at once.
- **Node.js and Deno:** the queue looks for due jobs every `JOB_QUEUE.pollIntervalSeconds`, also while other jobs run and a slot is free. A new job can wait that long to start.
- **Cloudflare:** each alarm stops starting jobs after `JOB_QUEUE.softDeadlineSeconds` and sets the next. When the queue's storage fails, the error is logged and the next alarm comes a minute later. For CPU-heavy jobs raise `WORKER_VERSION.limits.cpu_ms` in `cloudflare-config.jsonc` (30 s by default).

## Testing

A handler is a plain function. Call it with a context and a job of your own:

```js
await handler(context, { id: 'job-1', name: 'expire-invite', payload: { inviteId }, attempt: 1, signal: new AbortController().signal });
```
