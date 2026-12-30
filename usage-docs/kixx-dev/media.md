# `kixx-dev media` — Site Media

`media upload` sends images to one of your [environments](env.md) and prints
the path its site serves each one at. What media is, and how to use it in a
page, is in [Media](../kixx-app/media.md).

```sh
kixx-dev media upload -e <environment> --file <path> [--file <path> ...] [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment, such as `production`. Required. |
| `-f`, `--file <path>` | One file to upload. Give it once for each file. At least one is required. |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found). File paths are
always read from the working directory.

## What you need

- An environment with a site origin, and its deploy key, from the
  `KIXX_DEPLOY_KEY` environment variable or
  `app.environments.<name>.deployKey` in `.kixx/secrets.json`. See
  [env.md](env.md) and [deploy-key.md](deploy-key.md).
- The object-store plugin in the app running there. Install it with
  `kixx-dev add object-store`, then deploy.

## Uploading files

```sh
kixx-dev media upload -e production --file photo.jpg --file images/logo.png
```

```
/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.jpg  photo.jpg
/media/9f2c4b7e1a6d8035c7e9b1f4a2d6083e5b7c9a1d3f5e7082b4c6d8eaf0123456.png  images/logo.png
```

Each line is the path to write in your page, then the file you gave. Files
upload in the order given.

The command checks every file before it sends one. If a file doesn't exist,
is a directory, or can't be read, it names each such file, uploads nothing,
and exits `2`.

### Each file needs its own `--file`

A shell pattern such as `--file *.jpg` does not work. The shell turns it into
several paths, and only the first belongs to the option. The command stops
with a usage error and uploads nothing.

For a folder of images, run the command once for each file:

```sh
for image in images/*.jpg; do
    kixx-dev media upload -e production --file "$image"
done
```

### Running it again

Running the command again is always safe. The site answers with the same path
for a file it already has, and stores nothing twice.

This matters when a run stops part-way, because the network failed for
example. The files before the failure are already uploaded, and their paths
are printed. Run the same command again to finish.

## When a file is refused

The site takes JPEG, PNG, WebP, GIF, and AVIF images up to 10 MB, unless the
app's [settings](../kixx-app/media.md#settings) say otherwise. When it refuses
a file, the command goes on with the others, then lists the refused files and
exits `32`:

```
/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.jpg  photo.jpg
```

```
The "production" environment at https://www.example.com refused 1 file:
  "drawing.svg" (HTTP 415): The file is not an image of an allowed type. Allowed: image/jpeg, image/png, image/webp, image/gif, image/avif.
```

`HTTP 413` means the file is too large, and `HTTP 415` that it isn't an
allowed image type.

The command also refuses what [`release list`](release.md) refuses, with the
same codes: `DeployKeyRejectedError` when the site refuses the deploy key,
`ServerUnreachableError` when the site can't be reached or has no media
endpoint (its app doesn't install object-store), `ServerOverloadedError` when
it stays overloaded, and a plain `UsageError` when it is refusing requests
from your address after too many with a wrong key. Each exits `2` and stops
the run.

## Local development

The command sends files to a deployed environment. `-e development` is
refused, because the local environment has no site address and no deploy key.

The dev server keeps media of its own. An image uploaded to a deployed
environment doesn't appear in `kixx-dev dev` until you send the same file to
the dev server too, and an image sent only to the dev server is missing from a
deployed environment until this command sends it there. The path is the same in
both places.

With the dev server running, send it the file:

```bash
curl --data-binary @photo.jpg \
    --header "Content-Type: application/octet-stream" \
    http://localhost:2026/admin-api/v1/media
```

More about this is in
[Media in local development](../kixx-app/media.md#media-in-local-development).

## `--json`

The deploy key is never in the output. `data` is:

```json
{
  "environment": "production",
  "origin": "https://www.example.com",
  "uploaded": [
    {
      "file": "photo.jpg",
      "path": "/media/4a7d1ed414474e4033ac29ccb8653d9b0a1f7f2c0b5e2a7e6f3c9d8b1a2c3d4e.jpg",
      "contentType": "image/jpeg",
      "size": 48213,
      "created": true
    }
  ]
}
```

`file` is the path as you gave it. `created` is `false` when the site already
had the file.

With exit `32`, `error.code` is `MediaRejected`, and `data` also lists the
refused files:

```json
"rejected": [
  { "file": "drawing.svg", "status": 415, "code": "MediaTypeNotAllowed", "detail": "The file is not an image of an allowed type. Allowed: image/jpeg, image/png, image/webp, image/gif, image/avif." }
]
```

`code` and `detail` are `null` when the answer held none, as when Cloudflare
itself refuses a very large file.

## Exit codes

`0` when the site has every file. Otherwise one of the codes above; the full
table is in [commands.md](commands.md#exit-codes).
