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
on the server.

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
