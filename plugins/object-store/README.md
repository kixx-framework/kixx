Object Store
============

The object-store plugin: a store for files of any size, by bucket and key. A bucket is a directory on Node.js and Deno, with a `node:sqlite` manifest beside it, and an R2 bucket on Cloudflare. Your app code is the same on both. It needs no other plugin.

It registers one service, `ObjectStore`, with five operations: `put`, `get`, `head`, `delete`, and `list`. `docs/object-store.md` is the guide.

Installing
----------

```
kixx-dev add object-store
```

It copies the plugin into your project's `plugins/object-store/`, rewrites the generated files, and records the plugin in `kixx.lock.json`. In a project with a `cloudflare-config.jsonc` it also writes each bucket's name into each environment, as `OBJECT_STORE.buckets.<bucket>.bucketName`; `kixx-dev cloudflare provision` then creates the buckets. On Node.js and Deno nothing else is needed. See `usage-docs/kixx-dev/add.md`.

`kixx-dev remove object-store` takes the plugin's code out again. The buckets and everything in them stay. See `usage-docs/kixx-dev/remove.md`.

Configuration
-------------

One config key, `OBJECT_STORE`. The plugin declares no secret.

| Target | Block | Default |
| --- | --- | --- |
| Node.js and Deno | `{ "path": "<directory>", "buckets": { "<name>": { "path"?: "<directory>" } } }` | `path` is `data/object-store`; the buckets are `files`, under it, and `media`, with the `path` `data/media` |
| Cloudflare | `{ "buckets": { "<name>": { "bindingName", "bucketName" } } }` | the buckets are `files` (`FILES_BUCKET`) and `media` (`MEDIA_BUCKET`); each bucket's name is in each environment's own config |

The manifest declares the whole map as R2 buckets (`cloudflare.r2Buckets`), so a bucket you add to an environment's config is created and bound like the plugin's own. It marks `media` as shared: every environment on Cloudflare uses the same `media` bucket.

Nothing opens a bucket at startup. Node.js creates the directories on the first operation, and Cloudflare reads the binding from the request's environment on every call.

Layout
------

```
plugins/object-store/
├── plugin.json                      the manifest
├── docs/object-store.md             the guide to the ObjectStore service
├── lib/object-store/                the contract every adapter meets, and the checks of keys and bodies they share
└── adapters/
    ├── node/                        the store on the file system, and the router over one store per directory
    └── cloudflare/                  the store on R2
```

Tests
-----

The tests mirror this directory under `test/plugins/object-store/`. One contract suite, `test/plugins/object-store/lib/object-store/object-store-conformance.js`, runs against both adapters: over a real directory, and over the shared R2 fake.

```
node run-tests.js test/plugins/object-store
deno run -A run-tests.js test/plugins/object-store
```
