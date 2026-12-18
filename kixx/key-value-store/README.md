# Key/Value Store

The `KeyValueStore` service: a cache-like flat keyspace of values with optional expiration, on SQLite under Node.js and Deno and on Workers KV on Cloudflare. The contract is `key-value-store-interface.js`.

Module paths here are from core's directory, which is `kixx/` in a project.

## Key/Value Collections

`base-key-value-store-collection.js` and `base-key-value-store-record.js` give a record type a Collection over the store, the same pattern as the document store's Collections, with no database. Records are JSON at the key `<TYPE>_<id>`. The store is eventually consistent on Cloudflare (a delete or overwrite can take about 60 seconds to be seen everywhere), and there is no concurrency control, index, or ordering. Use it for short-lived data such as rate-limit counters; use the doc-store plugin for data that must be read back at once.

`app/collections/rate-limit-collection.js`:

```js
import Collection from '../../kixx/key-value-store/base-key-value-store-collection.js';
import Record from '../../kixx/key-value-store/base-key-value-store-record.js';

export class RateLimitRecord extends Record {
    get count() {
        return this.get('count');
    }
}

export default class RateLimitCollection extends Collection {
    static TYPE = 'RateLimit';
    static Record = RateLimitRecord;
}
```

Register it with the service:

```js
context.registerCollection('RateLimit', new RateLimitCollection({ db: context.getService('KeyValueStore') }));
```

- `static TYPE` is required; the constructor throws `AssertionError` if it isn't overridden. `static Record` pairs the Collection with its Record subclass.
- **`get(context, id)`**: a Record, or `null` when absent or expired.
- **`put(context, input, options)`**: creates or overwrites. Input is a Record or a plain object: `type` is dropped, a non-empty `id` kept (else `generateUniqueId(attributes)`, a random UUID by default), and `validate()` runs first. `options` is `{ ttlSeconds }` (an integer of at least 60) or `{ expiresAt }` (future Unix seconds), not both. Resolves the Record it wrote; nothing is read back.
- **`delete(context, id)`**: resolves `undefined`.
- `get()` and `delete()` throw `AssertionError` on an empty id.

A Record has `get()`, `set()`, `merge()`, `deepMerge()`, a `validate()` you override (throw a `ValidationError`), `toDocument()`, and `toObject()`. Its only metadata is `type` and `id`: no version, timestamps, or `meta` key.
