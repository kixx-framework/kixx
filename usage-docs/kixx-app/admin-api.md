# Admin API v1

The Admin API provides operator-only JSON endpoints under one URL prefix:

```text
/admin-api/v1
```

- **Migrations** come with the doc-store plugin and take the app's
  [deploy key](#authentication-the-deploy-key), the same key as the
  [Publishing API](publishing-api.md). Nothing else is needed: no admin
  account, no roles, no permissions.
- **Media** upload comes with the object-store plugin, and takes the deploy key
  too.
- **Jobs** and the **admin invite** endpoint describe code that isn't a
  plugin yet. Until the job queue and the admin plugin ship, a project doesn't
  serve them. Their sections are kept for reference.

Examples in this document use `http://localhost:2026`, the default development
server origin.

## Endpoint summary

| Method | Path | Authentication | Purpose |
| --- | --- | --- | --- |
| `GET` | `/admin-api/v1/migrations` | Deploy key | List declared migrations and their durable status |
| `POST` | `/admin-api/v1/migrations/:id/run` | Deploy key | Run one migration batch |
| `POST` | `/admin-api/v1/media` | Deploy key | Upload an image to the site's media |
| `GET` | `/admin-api/v1/jobs` | Admin HTTP Basic, `urn:kixx:list` on `urn:kixx:admin:jobs` | List queued, running, and finished jobs |
| `GET` | `/admin-api/v1/jobs/:id` | Admin HTTP Basic, `urn:kixx:get` on `urn:kixx:admin:jobs` | Get one job |
| `POST` | `/admin-api/v1/jobs/:id/retry` | Admin HTTP Basic, `urn:kixx:update` on `urn:kixx:admin:jobs` | Re-queue a failed job |
| `GET` | `/admin-api/v1/job-schedules` | Admin HTTP Basic, `urn:kixx:list` on `urn:kixx:admin:jobs` | List recurring job schedules |
| `POST` | `/admin-api/v1/users/invite` | Invite bearer token | Redeem an invite and create an admin account |

The list endpoints accept an optional trailing slash.

Only the methods shown above are allowed. A different method on a recognized
path returns `405 Method Not Allowed` with an `Allow` header.

## Protocol conventions

### JSON:API media type

Every `POST` body must use the JSON:API media type, except a media upload,
whose body is the file itself:

```http
Content-Type: application/vnd.api+json
```

Media-type parameters such as `charset=utf-8` are accepted. A missing or
different media type returns `415 Unsupported Media Type`.

Successful responses also use:

```http
Content-Type: application/vnd.api+json; charset=utf-8
```

The API does not require an `Accept` header.

### Resource documents

Write endpoints accept one JSON:API resource:

```json
{
    "data": {
        "type": "ResourceType",
        "attributes": {}
    }
}
```

Both `data` and `data.attributes` must be objects, and `data.type` must be a
non-empty string. A malformed document returns `400 Bad Request`. A valid
document with the wrong resource type returns `409 Conflict` with code
`JsonApiResourceTypeMismatch`.

Request resource IDs are not used. Attributes not documented for an endpoint
are ignored.

### Error documents

Expected errors use a JSON:API error document. A validation failure can
return more than one error object:

```json
{
    "errors": [
        {
            "status": "422",
            "code": "VALIDATION_ERROR",
            "title": "ValidationError",
            "detail": "Force cannot be used during a dry run",
            "source": "force"
        }
    ]
}
```

`source` names the invalid field and may be omitted for other errors.

Common failures:

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `BAD_REQUEST_ERROR` | Invalid JSON, malformed JSON:API envelope, invalid query parameter, or invalid cursor |
| `401` | `DeployKeyRequired` | The deploy key is missing, malformed, or wrong (migrations, media) |
| `401` | `UNAUTHENTICATED_ERROR` | Required credentials are absent or malformed (jobs, invite) |
| `401` | `InvalidCredentials` | Admin email or password was rejected (jobs) |
| `403` | `FORBIDDEN_ERROR` | Authenticated admin lacks the required permission (jobs) |
| `404` | `NOT_FOUND_ERROR` | A requested migration or job ID does not exist |
| `405` | `METHOD_NOT_ALLOWED_ERROR` | Method is not allowed on the recognized path |
| `409` | `JsonApiResourceTypeMismatch` | Request resource type is wrong |
| `415` | `UNSUPPORTED_MEDIA_TYPE_ERROR` | Request `Content-Type` is not JSON:API |
| `422` | `VALIDATION_ERROR` | One or more attributes are invalid |
| `429` | `TooManyFailedAttempts` | Too many wrong deploy keys from this IP (migrations, media) |

Endpoint-specific errors are listed with their endpoints. Unexpected failures
return a generic server error without internal details.

## Authentication: the deploy key

The migrations and media endpoints take the app's deploy key as a bearer
credential, exactly as the Publishing API does:

```http
Authorization: Bearer kxdk_<64 hex characters>
```

The key is checked before the body is read. A missing, malformed, or wrong
key returns `401` with code `DeployKeyRequired`; repeated failures from one IP
return `429` with code `TooManyFailedAttempts`. A valid key grants all of
these endpoints. Making a key, storing its hash as `DEPLOY_KEY_HASH`, and
the failure limit are described in
[the Publishing API](publishing-api.md#authentication-the-deploy-key).

**In `development` with no `DEPLOY_KEY_HASH` set, the endpoints are open**:
every request is accepted, with or without a credential. Every other
environment requires the hash, and boot fails without it.

The migrations ledger records who started a run as the deploy key actor: the first 12
characters of `DEPLOY_KEY_HASH`, or `development` when the key is open.

## List migrations

```http
GET /admin-api/v1/migrations
```

Returns every migration the app and its installed plugins declare in the
deployed build, in id order. Ledger records for migrations no longer declared
are not returned.

### Response

```http
HTTP/1.1 200 OK
Content-Type: application/vnd.api+json; charset=utf-8
```

```json
{
    "data": [
        {
            "type": "Migration",
            "id": "2026-12-20-create-visits",
            "attributes": {
                "owner": "app",
                "description": "Create the visits table.",
                "status": "pending",
                "stats": null,
                "batchCount": null,
                "startedBy": null,
                "startedAt": null,
                "completedAt": null,
                "error": null
            }
        }
    ]
}
```

Migration attributes are:

| Attribute | Type | Meaning |
| --- | --- | --- |
| `owner` | string | `app`, or the name of the plugin that declares the migration |
| `description` | string | Operator-facing description from the migration module |
| `status` | `pending`, `running`, `applied`, or `failed` | Current lifecycle state |
| `stats` | object or `null` | Finite numeric counters accumulated across committed real batches |
| `batchCount` | integer or `null` | Number of successfully committed real batches |
| `startedBy` | string or `null` | Id of the actor that started the current real run (the deploy key actor) |
| `startedAt` | ISO date-time string or `null` | Time the current real run began |
| `completedAt` | ISO date-time string or `null` | Time the run applied or failed |
| `error` | string or `null` | Client-safe failure message for a failed run |

A migration with no ledger record is `pending` with all nullable fields
`null`. Dry runs never write the ledger, so they never change this output.

### Example

```bash
curl --header "Authorization: Bearer $DEPLOY_KEY" \
    http://localhost:2026/admin-api/v1/migrations
```

## Run a migration batch

```http
POST /admin-api/v1/migrations/:id/run
Content-Type: application/vnd.api+json
```

One request runs one bounded batch. Repeat until the response has
`done: true`. An `:id` no migration declares returns `404`.

### Request

The required resource type is `MigrationRun`.

```json
{
    "data": {
        "type": "MigrationRun",
        "attributes": {
            "dryRun": false,
            "force": false,
            "cursor": null
        }
    }
}
```

All attributes are optional:

| Attribute | Type | Default | Meaning |
| --- | --- | --- | --- |
| `dryRun` | boolean | `false` | Preview one batch without application-data, external, or ledger mutations |
| `force` | boolean | `false` | Restart an applied or failed real run from the beginning |
| `cursor` | non-empty string or `null` | `null` | Opaque caller-owned cursor for a dry run |

`dryRun` and `force` cannot both be `true` (`422` on `force`). Real runs
ignore `cursor` and load progress from the ledger. Return a dry-run cursor
unchanged; do not parse it.

An empty attributes object starts or resumes a real run:

```json
{
    "data": {
        "type": "MigrationRun",
        "attributes": {}
    }
}
```

### Response

```http
HTTP/1.1 200 OK
Content-Type: application/vnd.api+json; charset=utf-8
```

```json
{
    "data": {
        "type": "MigrationRun",
        "id": "2026-12-20-create-visits",
        "attributes": {
            "done": true,
            "cursor": null,
            "stats": {},
            "status": "applied",
            "dryRun": false
        }
    }
}
```

| Attribute | Type | Meaning |
| --- | --- | --- |
| `done` | boolean | Whether this migration run has completed |
| `cursor` | non-empty string or `null` | Next dry-run cursor, or the stored real-run cursor; `null` on completion |
| `stats` | object | Dry-run counters for this batch, or accumulated counters for a real run |
| `status` | `dry-run`, `running`, or `applied` | Outcome after this batch |
| `dryRun` | boolean | Whether this was a dry-run batch |

### Real-run lifecycle

- The first real request creates a `running` ledger record before invoking the
  migration.
- A successful non-terminal batch commits its cursor, accumulates its numeric
  stats, increments `batchCount`, and remains `running`.
- A successful terminal batch stores a null cursor and becomes `applied`.
- A `running` migration resumes at its last successfully committed cursor.
- A `failed` migration resumes at its last successfully committed cursor when
  `force` is false. Its accumulated stats and original start identity/time are
  preserved.
- `force: true` resets an `applied` or `failed` migration to a fresh run. Its
  cursor, stats, batch count, start identity, and timestamps are reset. It
  never undoes data a migration changed.
  `force` is ignored for a `running` migration, which resumes.
- Running an already-applied migration without force returns `409` with code
  `MigrationAlreadyAppliedError`.

Real batches use optimistic concurrency (each write checks that nobody else
changed the record first). If another operator advanced the migration, the
request returns `409` with code `MigrationConcurrencyError`; reload and retry. If a real run's stored
cursor is invalid, the ledger becomes failed and the request returns `409` with
code `MigrationCursorConflictError`; restart it with `force: true`.

If a migration batch fails, failure bookkeeping is best effort. The ledger
preserves the last committed cursor and stats and normally becomes `failed` with
a safe error message. Application writes and the ledger commit are not atomic,
so migration implementations must be idempotent in case a batch is replayed.

### Dry-run lifecycle

A dry run does the migration's normal reads and counting but no
application-data, external, or ledger writes. Its `status` is always
`dry-run`. The caller owns progress: start with `cursor: null` and pass each
returned cursor to the next request until `done`. An invalid cursor returns
`400`.

### Examples

Run one real batch:

```bash
curl --header "Authorization: Bearer $DEPLOY_KEY" \
    --header 'Content-Type: application/vnd.api+json' \
    --data '{"data":{"type":"MigrationRun","attributes":{}}}' \
    http://localhost:2026/admin-api/v1/migrations/2026-12-20-create-visits/run
```

Run the first dry-run batch:

```bash
curl --header "Authorization: Bearer $DEPLOY_KEY" \
    --header 'Content-Type: application/vnd.api+json' \
    --data '{"data":{"type":"MigrationRun","attributes":{"dryRun":true}}}' \
    http://localhost:2026/admin-api/v1/migrations/2026-12-20-create-visits/run
```

## Upload media

```http
POST /admin-api/v1/media
Content-Length: <bytes>
```

Stores one image as the site's media. Needs the object-store plugin. What media
is, and how environments share it, is in [Media](media.md).
[`kixx-dev media upload`](../kixx-dev/media.md) calls this endpoint for you.

### Request

The body is the file's raw bytes: no form, no JSON, and no file name.
`Content-Length` is required. The server reads the type from the bytes and
ignores `Content-Type`. By default it accepts JPEG, PNG, WebP, GIF, and AVIF
images up to 10 MB; the app's [`MEDIA` config](media.md#settings) can change
that.

### Response

`201 Created` when the image was stored, and `200 OK` when the site already had
it. Both have the same body, so sending a file again is safe.

```json
{
    "data": {
        "type": "Media",
        "id": "4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.png",
        "attributes": {
            "path": "/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.png",
            "contentType": "image/png",
            "size": 48213
        }
    }
}
```

| Attribute | Type | Meaning |
| --- | --- | --- |
| `path` | string | Where the site serves the image. Write this in your pages |
| `contentType` | string | The type the server found in the bytes |
| `size` | integer | The file's size in bytes |

### Errors

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `BAD_REQUEST_ERROR` | `Content-Length` is not a decimal integer |
| `411` | `LengthRequired` | `Content-Length` is missing |
| `413` | `MediaTooLarge` | The file is over `MEDIA.maxUploadBytes` |
| `415` | `MediaTypeNotAllowed` | The bytes are not an image of an allowed type. SVG never is |

Cloudflare refuses a request over your domain's plan limit before it reaches
the app: also a `413`, but not a JSON:API document.

There is no endpoint to list or delete media.

### Example

```bash
curl --data-binary @photo.jpg \
    --header "Authorization: Bearer $DEPLOY_KEY" \
    --header "Content-Type: application/octet-stream" \
    http://localhost:2026/admin-api/v1/media
```

## Admin HTTP Basic authentication (jobs)

The jobs endpoints use HTTP Basic credentials: an admin email address and
password. The migrations and media endpoints don't; they take the deploy key.

```http
Authorization: Basic <base64(email:password)>
```

The email is trimmed and case-insensitive. The first colon separates the
email from the password, so passwords may contain colons. Missing, malformed, empty-username, and empty-password Basic
credentials return `401`. An unknown email and an incorrect password return the
same `InvalidCredentials` response to avoid account enumeration.

Permissions come from the account's stored role IDs on every request:

| Role | Jobs |
| --- | --- |
| `root-admin` | Yes |
| `developer` | Yes |
| `admin` | No |
| `editor` | No |

Unknown role IDs grant nothing.

Basic-auth endpoints authenticate and authorize before checking the body. The
invite endpoint checks, in order: media type, Bearer credential, JSON shape,
invite state, account attributes.

## Jobs

Inspect and recover background jobs.

How jobs behave:

- Delivery is at-least-once, so a job may run more than once.
- An expected `OperationalError` (I/O, integration, storage) is retried with
  exponential backoff (full jitter, starting at 10 seconds, capped at 1 hour)
  until `maxAttempts` is reached. Other expected errors fail the job at once.
  A boolean `retryable` on the error overrides either default. An unexpected
  error fails the job without retry.
- A run that outlives its timeout plus 30 seconds counts as a failed attempt.
- A stored job whose name is no longer registered fails with `UnknownJob`.
- Finished jobs are purged by age: completed after 7 days and failed after
  30 in the shipped config (`JOB_QUEUE.retention`). Active jobs are never
  purged.

### List jobs

```http
GET /admin-api/v1/jobs?status=failed&name=expire-admin-invite&limit=50&cursor=<cursor>
```

Returns jobs newest first. All query parameters are optional; an empty value
is treated as absent, and a repeated parameter returns `400`.

| Parameter | Meaning |
| --- | --- |
| `status` | `pending`, `running`, `completed`, or `failed` |
| `name` | Registered job name |
| `limit` | Integer from 1 through 200; default 50 |
| `cursor` | Opaque cursor from the previous page's `meta.cursor` |

```json
{
    "data": [
        {
            "type": "Job",
            "id": "<uuid>",
            "attributes": {
                "name": "expire-admin-invite",
                "key": null,
                "scheduleName": null,
                "payload": {},
                "status": "failed",
                "attempt": 3,
                "maxAttempts": 3,
                "runAt": "2026-10-13T12:00:00.000Z",
                "scheduledFor": null,
                "createdAt": "2026-10-13T11:59:00.000Z",
                "updatedAt": "2026-10-13T12:00:05.000Z",
                "finishedAt": "2026-10-13T12:00:05.000Z",
                "lastError": {
                    "name": "OperationalError",
                    "message": "Upstream timed out",
                    "expected": true
                }
            }
        }
    ],
    "meta": {
        "cursor": null
    }
}
```

`meta.cursor` is `null` on the last page. An invalid cursor returns `400`.

### Get a job

```http
GET /admin-api/v1/jobs/:id
```

Returns one `Job` resource. An unknown or purged ID returns `404`.

### Retry a job

```http
POST /admin-api/v1/jobs/:id/retry
```

No request body is needed. Resets a `failed` job to attempt 0, due now, and
returns the re-queued `Job` resource. An unknown ID returns `404`. A job that
is not `failed`, or whose dedupe key or schedule is held by an active job,
returns `409` with code `CONFLICT_ERROR` and is left unchanged.

### List job schedules

```http
GET /admin-api/v1/job-schedules
```

```json
{
    "data": [
        {
            "type": "JobSchedule",
            "id": "<job-name>",
            "attributes": {
                "cron": "*/15 * * * *",
                "nextRunAt": "2026-10-13T12:15:00.000Z",
                "lastEnqueuedAt": "2026-10-13T12:00:00.000Z",
                "lastJobId": "<uuid>"
            }
        }
    ]
}
```

`cron` is a UTC 5-field expression. `lastEnqueuedAt` and `lastJobId` are
`null` before the first occurrence.

### Admin panel

The admin panel at `/admin/jobs` (Developers → Background Jobs) uses the
same queue and permissions, with cookie sign-in and CSRF protection instead
of HTTP Basic. It also lists registered jobs and adds Run now, which queues
a registered job with a JSON payload. Run now has no API equivalent.

## Accept an admin invite

```http
POST /admin-api/v1/users/invite
Authorization: Bearer <invite-token>
Content-Type: application/vnd.api+json
```

The one-time invite token is the credential; Basic credentials are not
accepted.

### Request

The required resource type is `AdminUser`.

```json
{
    "data": {
        "type": "AdminUser",
        "attributes": {
            "emailAddress": "new-admin@example.com",
            "password": "at-least-12-chars"
        }
    }
}
```

| Attribute | Requirements |
| --- | --- |
| `emailAddress` | Required string in a basic email-address shape; trimmed and lowercased before storage |
| `password` | Required string, 12 to 256 characters; preserved exactly as submitted |

An absent or malformed Bearer header returns `401`. An unknown, expired,
revoked, used, or concurrently redeemed token returns the same `403` with code
`InvalidInvite`, so clients can't probe invite state.

Stored invites grant their configured roles. `ADMIN_BOOTSTRAP_TOKEN`, when
configured and unused, grants `root-admin`. It is single-use: consumption is
recorded even while the environment value stays configured.

### Response

The endpoint creates the account but does not create a login session.

```http
HTTP/1.1 201 Created
Content-Type: application/vnd.api+json; charset=utf-8
```

```json
{
    "data": {
        "type": "AdminUser",
        "id": "<admin-user-id>",
        "attributes": {
            "emailAddress": "new-admin@example.com",
            "userCreationDate": "2026-08-27T12:00:00.000Z"
        }
    }
}
```

The response never includes the password, password hash, invite token, or
assigned roles.

### Conflict and consumption behavior

- If the email already exists when checked, the response is `409` with code
  `NewUserConflictError`; the invite is not consumed.
- The invite is consumed before the user is written, so one token can't
  create two admins under concurrent redemption.
- If another signup claims the email between the initial check and user write,
  the response is `409` with code `InviteSpentInEmailRace`; the invite has been
  consumed and a new invite is required.
- If the account write fails after consumption, the invite stays consumed.
  Reopening it could let one token create multiple accounts.

### Example

```bash
curl \
    --header 'Authorization: Bearer invite-secret' \
    --header 'Content-Type: application/vnd.api+json' \
    --data '{"data":{"type":"AdminUser","attributes":{"emailAddress":"new-admin@example.com","password":"at-least-12-chars"}}}' \
    http://localhost:2026/admin-api/v1/users/invite
```

## Operator workflows

### Safely apply a migration

1. List migrations and select a `pending` or intended `failed` migration.
2. Dry-run batches from a null cursor until `done` is true, carrying each
   returned cursor forward.
3. Review the dry-run stats.
4. Submit real-run batches until `done` is true. Do not send the dry-run cursor;
   the server owns real-run progress.
5. List migrations again and confirm `status: "applied"` and the accumulated
   stats.

Use `force` only to restart a failed migration from the beginning or to
deliberately rerun an applied one.

### Bootstrap the first admin

1. Configure a strong, secret `ADMIN_BOOTSTRAP_TOKEN` in the deployment: a
   long random value.
2. Redeem it once through the invite endpoint.
3. Remove the environment value after the root admin is created. The consumed
   marker prevents reuse even before removal.

[`kixx-dev admin migrations`](../kixx-dev/admin.md) speaks the migrations
endpoints for you, with the deploy key: it lists, and runs one batch per
command. The `kixx-dev admin` commands for invites are not available in this
version; see the [command list](../kixx-dev/commands.md).
