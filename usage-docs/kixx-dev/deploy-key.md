# `kixx-dev deploy-key` — The deploy key

The deploy key is the secret that lets `kixx-dev` publish to one of your
sites. Each [environment](env.md) has its own.

A deploy key comes as a pair:

- **The key** stays with whoever publishes: you, or your CI job.
- **The hash** of the key goes on the server. The server never holds the key
  itself, so reading the server's settings doesn't reveal it.

## `kixx-dev deploy-key generate`

```sh
kixx-dev deploy-key generate [directory]
```

Makes a new key and its hash, and prints both. It takes no options of its
own. It runs inside a project, because your project's own Kixx makes the
key: that way the key is one your site accepts. The project is found from
`directory`, or from the working directory when you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

```
$ kixx-dev deploy-key generate
The deploy key. It is shown this once and is not saved anywhere:

    kxdk_...

Its hash, which is the server's DEPLOY_KEY_HASH:

    ...

Where each goes:

- The key: where kixx-dev reads it. Either the KIXX_DEPLOY_KEY environment
  variable, such as a CI secret, or app.environments.<env>.deployKey in
  .kixx/secrets.json, which git must ignore.
- The hash: the server's secrets, as DEPLOY_KEY_HASH. On a Node.js or Deno host
  that is the .env.<env>.secrets file.
```

**The key is shown once.** `kixx-dev` saves it nowhere, and nothing can show
it again: the hash can't be turned back into the key. Copy it before you
close the terminal. If you lose it, generate a new pair and replace the hash
on the server. On Cloudflare,
[`kixx-dev deploy-key rotate`](#kixx-dev-deploy-key-rotate) does both.

The command writes no file, reads none of your settings, and contacts no
site. Run it as often as you like: every run makes a different pair, and a
pair does nothing until you put it in place.

### Where the key goes

`kixx-dev` looks for an environment's key in two places, in this order:

1. The `KIXX_DEPLOY_KEY` environment variable. Use this in CI: store the key
   as a repository secret and hand it to the job as this variable.
2. `app.environments.<env>.deployKey` in `.kixx/secrets.json`, in your
   project or in your home directory:

   ```json
   {
       "app": {
           "environments": {
               "production": {
                   "deployKey": "kxdk_..."
               }
           }
       }
   }
   ```

Never commit `.kixx/secrets.json`. Your project's `.gitignore` must ignore
it; [`kixx-dev env create`](env.md#kixx-dev-env-create) adds the lines that
do. There is no command-line option for the key: an argument ends up in
your shell history and in the process list.

### Where the hash goes

The hash is the value of the server's `DEPLOY_KEY_HASH` secret. On a Node.js
or Deno host, put it in the environment's `.env.<env>.secrets` file, which
git ignores:

```
DEPLOY_KEY_HASH=<the hash>
```

Then restart the server. The hash is not the key, but treat it as a secret
anyway: keep it out of git.

### `--json`

With `--json`, stdout holds one JSON object, and nothing else is printed.

| Field | Value |
| --- | --- |
| `data.key` | The deploy key. |
| `data.hash` | Its hash: 64 lowercase hex characters. |

This is the one `kixx-dev` command whose output holds a secret. Take care
where a script sends it: don't write it to a log.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The key and its hash were made. |
| `3` | Not inside a Kixx project, the project's version is not supported, or the project's `kixx/` has no deploy key module. |

See [commands.md](commands.md#exit-codes) for the whole table.

## `kixx-dev deploy-key rotate`

```sh
kixx-dev deploy-key rotate -e <environment> [directory]
```

Replaces an environment's deploy key on Cloudflare, in one step. Use it
when a key may have leaked, when someone who had it leaves, or on a
schedule.

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment whose key to replace, such as `production`. Required. |

It needs a provisioned environment and a Cloudflare API token, as
[`kixx-dev cloudflare provision`](cloudflare.md#what-you-need) does. It
does not need the old key.

What it does, in order:

1. Checks your project's settings, and that the Worker exists and serves
   its newest version (else exit `22`; see
   [secrets.md](secrets.md#the-version-check-and-exit-22)). After a
   rollback in the Cloudflare dashboard, run
   `kixx-dev deploy -e <environment> --allow-downtime` first.
2. Makes a new key with your project's own Kixx.
3. Saves the key in your project's `.kixx/secrets.json`, at
   `app.environments.<environment>.deployKey`, in place of any key recorded
   there. Everything else in the file is kept. It first makes sure
   `.gitignore` ignores `.kixx/` (except `config.json`).
4. Sets the key's hash as the Worker's `DEPLOY_KEY_HASH` secret. Cloudflare
   puts it live by itself, within a few seconds. No code is uploaded and no
   deploy is needed.

```
$ kixx-dev deploy-key rotate -e production
Made a new deploy key for the "production" environment and saved it in
.kixx/secrets.json, at app.environments.production.deployKey. Its hash replaced
DEPLOY_KEY_HASH on the my-site Worker. The Worker's new version,
0d3f6a1e-8a52-4a6e-9a0b-2f1c7d5e4b3a, is serving: the old key stops working once
Cloudflare serves that version everywhere, in a few seconds.

Update KIXX_DEPLOY_KEY wherever it is stored, such as your CI secrets, with the
key in .kixx/secrets.json. The key is not printed.
```

**The key is never printed**, with `--json` either. Read it from
`.kixx/secrets.json`.

**Update every copy of the old key.** The old key stops working. Replace it
wherever it is stored: your CI's `KIXX_DEPLOY_KEY` secret, and a
teammate's `.kixx/secrets.json`.

**`KIXX_DEPLOY_KEY` in your shell wins over the file.** When the variable is
set, it still holds the old key after a rotation, and `kixx-dev` reads it
first. The command tells you. Unset it or replace it.

**When the last step fails,** the new key is already saved, and the Worker
still has the old key's hash, so the old key still works. The message says
so. Run the command again: it makes another key and sets its hash.

### On a Node.js or Deno host

`rotate` is for Cloudflare. On a Node.js or Deno host, do the same by hand:

1. Run `kixx-dev deploy-key generate`.
2. Put the new hash in the environment's `.env.<env>.secrets` file, as
   `DEPLOY_KEY_HASH`.
3. Restart the server.
4. Put the new key where `kixx-dev` reads it.

### `--json`

| Field | Value |
| --- | --- |
| `data.environment` | The environment's name. |
| `data.worker` | The Worker's name. |
| `data.action` | `"replaced"`, or `"added"` when the Worker had no `DEPLOY_KEY_HASH`. |
| `data.versionId` | The Worker's newest version after the change. `null` when the read after the change failed. |
| `data.deployed` | `true` when that version is serving. `null` when the read after the change failed. |
| `data.readBackFailed` | `true` when the hash was set and the read after it failed. Don't run the command again; check the Worker in the Cloudflare dashboard. |
| `data.savedTo` | `".kixx/secrets.json"`. |
| `data.files` | The files written: `[ { "path", "action" } ]`. |
| `data.environmentVariableSet` | `true` when `KIXX_DEPLOY_KEY` is set in the shell, and so still holds the old key. |

The key and its hash are never in the output.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The key was replaced. |
| `2` | A mistake in an option or a setting, no Worker yet, a `.kixx/secrets.json` that can't take the key, or Cloudflare refused. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `22` | The Worker doesn't serve its newest version. Nothing was saved or changed. |

See [commands.md](commands.md#exit-codes) for the whole table.
