# Media

Media is your site's images, kept outside git and outside your published
content. It comes with the object-store plugin:

```
kixx-dev add object-store
```

Each image is stored once, by its content, and served at a path that never
changes:

```
/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.png
```

## Using media in a page

Write the plain path in a page or template:

```html
<img src="/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.png" alt="Our team">
```

The same file has the same path in every environment. The page shows it
wherever that environment has the file; see
[Sharing media between environments](#sharing-media-between-environments).

To change an image, upload the new one and use its new path. Nothing deletes
media, so an old Release of your site keeps its images. Browsers may cache
media for good.

## What you can upload

JPEG, PNG, WebP, GIF, and AVIF images, up to 10 MB each. The server checks the
file's bytes, not its name or claimed type. SVG is not allowed, because it can
hold scripts. Images are served as they were uploaded: they are not resized or
converted.

Your app's code uploads with `uploadMedia()`; see
`plugins/object-store/docs/media.md` in your project.

## Settings

`MEDIA` is a block in `node-config.jsonc` and `cloudflare-config.jsonc`, in
each environment. Both keys have defaults, so leave it out unless you want
other limits:

```jsonc
"MEDIA": {
    "maxUploadBytes": 5242880, // 5 MB
    "allowedTypes": [ "image/jpeg", "image/png", "image/webp" ],
},
```

| Key | Meaning |
| --- | --- |
| `maxUploadBytes` | The largest file accepted, in bytes. Default: 10485760 (10 MB). |
| `allowedTypes` | The types accepted, from `image/jpeg`, `image/png`, `image/webp`, `image/gif`, and `image/avif`. Default: all five. Your list replaces the default list. |

The app doesn't start with any other type in the list, or with an empty list.

**Before you raise the limit:** the server holds each upload in memory while it
hashes it. On Cloudflare a Worker has 128 MB of memory for everything it is
doing, and Cloudflare refuses a request body over your domain's plan limit,
100 MB on Free and Pro and 200 MB on Business.

## Sharing media between environments

**On Cloudflare every environment uses the same R2 bucket**, `<app name>-media`.
An image uploaded to staging is there in production. The name is in
`cloudflare-config.jsonc`, at `OBJECT_STORE.buckets.media.bucketName` in each
environment. Keep it the same in all of them.

**On Node.js and Deno each environment has media of its own until you
configure it.** The default directory, `data/media`, is inside each
environment's own data directory. So an image uploaded to staging is missing in
production, and a page that uses it shows a broken image there.

Environments on one host can share. Give each the same absolute path in
`node-config.jsonc`:

```jsonc
"OBJECT_STORE": {
    "buckets": { "media": { "path": "/srv/my-site/media" } },
},
```

Each environment's server needs permission to write there. Move the files you
already have by moving the whole directory, with the servers stopped: it holds
the index of its files. Environments on different hosts can't share media this
way, and a network drive doesn't work.

**Your laptop has media of its own too.** An image uploaded to a deployed
environment doesn't appear in `kixx-dev dev`, on any platform, until the same
file is uploaded there. Its path is the same in both places.
