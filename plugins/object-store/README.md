Object Store
============

The object-store plugin: a store for files of any size, by bucket and key. A bucket is a directory on Node.js and Deno, with a `node:sqlite` manifest beside it, and an R2 bucket on Cloudflare. Your app code is the same on both. It needs no other plugin.

It also gives a site its media: images in the `media` bucket, served to anyone at `/media/<sha256>.<ext>`, and uploaded with the deploy key at `POST /admin-api/v1/media`. `docs/media.md` is the guide.

With the doc-store plugin installed it also has Files: uploads of any type, served at `/files/:fileId`, that can be replaced and unpublished. `docs/files.md` is the guide.

It registers one service, `ObjectStore`, with five operations: `put`, `get`, `head`, `delete`, and `list`. `docs/object-store.md` is the guide.

Import its functions from `mod.js`, never from a file inside it: `uploadMedia()` stores an image as media, and `getMediaLimits()` reads its limits. Files has an entry of its own, `files-mod.js`, which only a project with doc-store can load.

Installing
----------

```
kixx-dev add object-store
```

It copies the plugin into your project's `plugins/object-store/`, rewrites the generated files, and records the plugin in `kixx.lock.json`. In a project with a `cloudflare-config.jsonc` it also writes each bucket's name into each environment, as `OBJECT_STORE.buckets.<bucket>.bucketName`; `kixx-dev cloudflare provision` then creates the buckets. On Node.js and Deno nothing else is needed. See `usage-docs/kixx-dev/add.md`.

`kixx-dev remove object-store` takes the plugin's code out again. The buckets and everything in them stay. See `usage-docs/kixx-dev/remove.md`.

Configuration
-------------

Three config keys. The plugin declares no secret.

`MEDIA` limits what may be uploaded as media, on both targets: `maxUploadBytes` is 10485760 (10 MB) by default, and `allowedTypes` lists five image types. See `docs/media.md`.

`FILES` is used only with doc-store installed: `bucket` is `files` and `maxUploadBytes` is 52428800 (50 MB) by default. See `docs/files.md`.

`OBJECT_STORE` declares the buckets:

| Target | Block | Default |
| --- | --- | --- |
| Node.js and Deno | `{ "path": "<directory>", "buckets": { "<name>": { "path"?: "<directory>" } } }` | `path` is `data/object-store`; the buckets are `files`, under it, and `media`, with the `path` `data/media` |
| Cloudflare | `{ "buckets": { "<name>": { "bindingName", "bucketName" } } }` | the buckets are `files` (`FILES_BUCKET`) and `media` (`MEDIA_BUCKET`); each bucket's name is in each environment's own config |

The manifest declares the whole map as R2 buckets (`cloudflare.r2Buckets`), so a bucket you add to an environment's config is created and bound like the plugin's own. It marks `media` as shared: every environment on Cloudflare uses the same `media` bucket.

On Node.js and Deno each environment has its own media until each is given the same absolute `path` for the bucket; see `usage-docs/kixx-app/media.md`.

Nothing opens a bucket at startup. Node.js creates the directories on the first operation, and Cloudflare reads the binding from the request's environment on every call.

Layout
------

```
plugins/object-store/
├── plugin.json, plugin.js           the manifest; checks the media config at boot
├── mod.js                           the public functions; import from here
├── media-routes.js                  /media/<sha256>.<ext>
├── admin-media-routes.js            the upload endpoint, behind the deploy key
├── files-plugin.js, files-routes.js Files, loaded only with doc-store installed
├── files-mod.js                     the public functions of Files
├── docs/object-store.md             the guide to the ObjectStore service
├── docs/media.md                    the guide to media
├── docs/files.md                    the guide to Files
├── lib/object-store/                the contract every adapter meets, and the checks of keys and bodies they share
├── lib/media/                       the types, uploadMedia(), and the request handlers
├── lib/files/                       the File record, collections, transaction scripts, forms, and request handler
└── adapters/
    ├── node/                        the store on the file system, and the router over one store per directory
    └── cloudflare/                  the store on R2
```

Tests
-----

The tests mirror this directory under `test/plugins/object-store/`. One contract suite, `test/plugins/object-store/lib/object-store/object-store-conformance.js`, runs against both adapters: over a real directory, and over the shared R2 fake. `test/skeleton/object-store-project.test.js` boots a project that has this plugin and no doc-store.

```
node run-tests.js test/plugins/object-store
deno run -A run-tests.js test/plugins/object-store
```
