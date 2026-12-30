Files Guide
===========

Files are documents, images, and anything else people download from the site at an address that stays the same. Unlike media, a file can have any type, its content can be replaced, and it can be unpublished.

Files needs the doc-store plugin, which holds each file's record. In a project without doc-store it isn't loaded: there is no `/files` route and no collection. Add it with `kixx-dev add doc-store`, or take it away with `kixx-dev remove doc-store`. The content stays in the object store either way, and media works without it.

There are no pages for managing files until the Admin Panel is a plugin, and no HTTP way to upload one. Your app's code can use the functions below.

The Public Route
----------------

`GET` and `HEAD /files/:fileId` serve a published file to anyone.

- A file that doesn't exist, or isn't published, is a 404. A new file is not published.
- The `etag` changes when the content is replaced. The response is `cache-control: public, no-cache`, so a browser asks again each time, and gets a 304 when nothing changed.
- Images, PDF, audio, video, and plain text open in the browser. Anything else is a download, with the file's name.
- The type comes from the name's extension, and `x-content-type-options: nosniff` is set.

Using It From Code
------------------

Import from `files-mod.js`. It is a second public entry, beside `mod.js`, because it imports doc-store: a project without doc-store can't load it.

```javascript
import { UploadFileForm, createFile, publishFile, FileActionForm } from '../plugins/object-store/files-mod.js';

const file = await createFile(context, new UploadFileForm({
    filename: 'report.pdf',
    contentLength: bytes.byteLength,
    body: bytes,
    maxUploadBytes: context.config.env.FILES.maxUploadBytes,
}));

await publishFile(context, new FileActionForm({ fileId: file.id }));
// It is now at /files/<file.id>.
```

| Function | Does |
| --- | --- |
| `createFile(context, uploadFileForm)` | Stores the content, then a new, unpublished file |
| `getFile(context, fileId)` | Resolves the file, or `null` |
| `listFiles(context, cursor)` | Resolves `{ items, cursor }`, newest first, 25 to a page |
| `updateFileMetadata(context, fileId, fileMetadataForm)` | Sets the title and description |
| `publishFile(context, fileActionForm)`, `unpublishFile(context, fileActionForm)` | Starts or stops serving it |
| `replaceFile(context, fileId, uploadFileForm)` | Gives it new content at the same address, and deletes the old |
| `deleteFile(context, fileActionForm)` | Deletes it and its content. A published file is refused |

Each function validates its form. A file over `maxUploadBytes` is a `PayloadTooLargeError` (413) with the code `FileUploadTooLarge`. A stream that isn't as long as its `contentLength` is a `BadRequestError` with the code `FileContentLengthMismatch`. A missing file is a `NotFoundError` with the code `FileNotFound`.

`files-mod.js` also exports the `FileRecord`, `FileCollection`, and `FileContentCollection` classes, and `getFileEtag()` and `getContentDisposition()` for a handler of your own.

Where It Is Kept
----------------

A file's record is a `File` document in doc-store, with its title, description, and publish state. It needs no migration. Its content is an object in the `FILES.bucket` bucket, under `<file id>/<generation>`; each upload is a new generation. The two can't be written as one step, so a server that stops between them can leave an object no record names. So can a database that fails to answer: when it also can't say whether the record was saved, the object is kept. Such an object is never served.

Configuration
-------------

| Key | Default |
| --- | --- |
| `FILES.bucket` | `files`. It must be a bucket in `OBJECT_STORE.buckets`. |
| `FILES.maxUploadBytes` | `52428800` (50 MB) |

With doc-store installed, the app doesn't start when either is invalid. The `files` bucket is declared, and created on Cloudflare, with or without doc-store.
