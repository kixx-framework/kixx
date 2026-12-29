Media Guide
===========

Media is the site's images. They live in one bucket, `media`, and are served at a path made from their content:

```
/media/<sha256>.<ext>
```

The same bytes always have the same path, and what a path serves never changes. So a browser or proxy may keep a response for good (`cache-control: public, max-age=31536000, immutable`), and a page may refer to media by its plain path. Nothing in Kixx deletes or replaces media. It needs no other plugin.

`usage-docs/kixx-app/media.md` is the guide to using media in a site, and to sharing it between environments.

Uploading From Code
-------------------

```javascript
import { uploadMedia, getMediaLimits } from '../plugins/object-store/mod.js';

const { path, created } = await uploadMedia(context, await request.arrayBuffer());
```

`uploadMedia(context, bytes)` takes the whole file, an `ArrayBuffer` or a `Uint8Array`, and resolves `{ path, key, sha256, contentType, size, created }`. `created` is false when the site already had the file: uploading it again is safe and writes nothing.

Every way to upload media must go through this function, so each applies the same limits. It takes no content type and no file name: the bytes decide the type.

| Refused | Error | Code |
| --- | --- | --- |
| Over `MEDIA.maxUploadBytes` | `PayloadTooLargeError` (413) | `MediaTooLarge` |
| Not one of `MEDIA.allowedTypes` | `UnsupportedMediaTypeError` (415) | `MediaTypeNotAllowed` |

The key is a hash of the whole file, so the file is held in memory. `getMediaLimits(context)` returns `{ maxUploadBytes, allowedTypes }`. Use it to refuse a declared length before you read a body.

Uploading Over HTTP
-------------------

`POST /admin-api/v1/media` takes a file's raw bytes from anyone who holds the deploy key, and answers with its path. It requires `Content-Length`, so a file that is too large is refused before it is read. The request's `Content-Type` is ignored. `usage-docs/kixx-app/admin-api.md` documents it.

The handler, `lib/media/request-handlers/post-media.js`, calls `uploadMedia()`. It logs one line for each file it stores, with the deploy key's actor id and the file's key.

Types
-----

| Type | Extension | Recognized by |
| --- | --- | --- |
| `image/jpeg` | `jpg` | `FF D8 FF` |
| `image/png` | `png` | The eight-byte PNG signature |
| `image/webp` | `webp` | `RIFF`, four bytes, `WEBP` |
| `image/gif` | `gif` | `GIF87a` or `GIF89a` |
| `image/avif` | `avif` | An `ftyp` box with the brand `avif` or `avis` |

SVG is not allowed: it can hold scripts. Only the first bytes are checked, and no image is decoded, so a damaged image passes. Each response has the type of its extension and `x-content-type-options: nosniff`, so a browser never runs a file as something else.

Each type has one extension, so each file has one path. A stored file asked for under another extension is a 404.

Configuration
-------------

| Key | Default |
| --- | --- |
| `MEDIA.maxUploadBytes` | `10485760` (10 MB) |
| `MEDIA.allowedTypes` | All five types |

`allowedTypes` may only leave types out. A list in an environment's config replaces the default list whole. The app doesn't start when a value is invalid, when a type isn't in the table above, or when `OBJECT_STORE.buckets` has no `media`.
