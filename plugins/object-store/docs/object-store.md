Object Store Guide
==================

The `ObjectStore` service keeps files (images, exports, uploads) by bucket and key. Its contract is `lib/object-store/object-store-interface.js`.

```javascript
const store = context.getService('ObjectStore');

await store.put(context, 'files', 'reports/2027.csv', csv, { contentType: 'text/csv' });

const object = await store.get(context, 'files', 'reports/2027.csv');

if (object) {
    return new Response(object.body, { headers: { 'content-type': object.contentType } });
}
```

Operations
----------

Every method takes the request `context` and the bucket's name first.

| Method | Resolves |
| --- | --- |
| `put(context, bucket, key, body, options)` | The stored object's metadata. It creates the object or replaces it. |
| `get(context, bucket, key)` | The metadata and `body`, a web `ReadableStream`, or `null` when there is no such object. |
| `head(context, bucket, key)` | The metadata, or `null`. |
| `delete(context, bucket, key)` | Nothing. A key that isn't stored is no error. |
| `list(context, bucket, options)` | One page of objects, in key order. |

A read sees the latest write at once.

**Metadata** is `key`, `contentType`, `contentLength` (bytes), `etag`, `uploaded` (a `Date`), and `customMetadata`. The `etag` is opaque, and differs in kind between platforms.

**Bodies.** `put` takes a `ReadableStream`, an `ArrayBuffer`, a view of one, a string, or a `Blob`. Its options are `contentType`, `customMetadata` (an object of strings), and `contentLength`. A stream must carry bytes and needs a `contentLength`: R2 takes no stream of unknown length, so every platform refuses one. A body of another length fails with an `OperationalError` whose code is `ObjectContentLengthMismatch`. Nothing is stored, and an object already under the key stays as it was.

**Listing.** `list` takes `prefix`, `limit` (at most 1000, the default), `cursor`, `delimiter`, and `include` (`contentType` and `customMetadata`, which a listed object has only when you ask). It resolves `{ objects, truncated, cursor, delimitedPrefixes }`. While `truncated` is true, pass `cursor` back with the same options for the next page. With a `delimiter` such as `/`, keys that share the text up to it become one entry in `delimitedPrefixes`. A prefix matches exactly, letter case included.

**Errors.** A bad argument or a bucket the config doesn't declare throws an `AssertionError`. A failure of the platform throws an `OperationalError` with the platform's error as its `cause`.

Keys
----

A key is a non-empty string of at most 1,024 bytes in UTF-8. It may hold `/`. It can't:

- begin or end with `/`, or hold `//`
- have a segment, the text between two `/`, that is `.` or `..` or is over 255 bytes
- hold a control character, or text that isn't valid Unicode

Some keys are fine alone but not together. A bucket on Node.js and Deno is a directory, where one name can't be both a file and a directory, and where, on many computers, `Logo.png` and `logo.png` are one file. So a `put` there fails, with an `OperationalError` whose code is `ObjectKeyConflict`, for:

- a key and one below it, such as `a` and `a/b`
- keys that differ only by letter case, or only by how Unicode writes a character such as `é`

The stored object stays as it was. This is the same on every operating system. **R2 stores such keys and reports nothing**, so code tried only on Cloudflare can fail on Node.js later.

Platform Limits
---------------

- On Cloudflare, one key takes one write a second. A faster `put` may fail with an `OperationalError`. Node.js has no such limit.
- On Cloudflare, an object's metadata is at most 8,192 bytes. Node.js doesn't check.
- On Node.js and Deno, an object's whole path, the bucket's directory included, must fit the operating system's limit: 1,024 bytes on macOS and 4,096 on Linux. macOS also refuses a character Unicode has not assigned.
- An `etag` is the SHA-256 of the bytes on Node.js and R2's own value on Cloudflare. Compare it only with another from the same bucket.

Adding a Bucket
---------------

A bucket is a block in the config, by name. Declare it in every environment that uses it, and use its name. No manifest changes.

In `node-config.jsonc`:

```jsonc
"OBJECT_STORE": { "buckets": { "reports": {} } }
```

In `cloudflare-config.jsonc`, name the Worker binding:

```jsonc
"OBJECT_STORE": { "buckets": { "reports": { "bindingName": "REPORTS_BUCKET" } } }
```

Then run `kixx-dev add object-store` again: it writes the `bucketName` where it is missing and changes nothing else. `kixx-dev cloudflare provision` creates the bucket, and `kixx-dev deploy` binds it. The plugin's own buckets stay: a config adds to the map of buckets.

On Node.js a bucket's name must be a safe directory name: letters, digits, `_`, `.`, and `-`, beginning with a letter or digit.

Where Objects Live on Node.js and Deno
--------------------------------------

Buckets are directories under `OBJECT_STORE.path`, `data/object-store` by default:

```
data/object-store/
├── .manifest.sqlite                 every object's metadata
├── .tmp/                            writes in progress
└── files/reports/2027.csv           the object's bytes
```

A bucket whose block has a `path` has all three under that path instead. The `media` bucket does: its files are in `data/media/media/`. An absolute path is used as it is. A relative one resolves against the app directory, or `DATA_DIRECTORY` when it is set.

Several processes on one host may use the same directory, so environments share a bucket when each gives it the same absolute `path`. The directory must be on a local disk: SQLite's locks don't work over a network file system.

The manifest is what says an object exists. A file put into a bucket's directory by hand is not in the store.

Bucket Names on Cloudflare
--------------------------

`kixx-dev add` and `kixx-dev env create` name each environment's buckets `<Worker name>-<bucket>`, as in `my-site-staging-files`. A shared bucket has one name for every environment: `<app name>-<bucket>`, as in `my-site-media`. The names are recorded in `cloudflare-config.jsonc`, and you may choose others. A shared bucket's must be the same in every environment.
