# `kixx-dev secrets` — Set and Rotate Worker Secrets

```sh
kixx-dev secrets set -e production API_KEY
kixx-dev secrets rotate -e production API_KEY
```

These commands put one of your app's secrets on an environment's Worker on
Cloudflare. The value never goes on the command line: it comes from stdin,
a masked prompt, or a dotenv file. An argument typed after the name is
refused without being shown, in case it is the value.

- `kixx-dev secrets set -e <env> NAME` adds the secret, or replaces it when
  the Worker has it.
- `kixx-dev secrets rotate -e <env> NAME` replaces a secret the Worker
  already has. A secret the Worker lacks is refused, so a typo can't add a
  stray one. Use `set` to add one.

The Worker must exist: create it with
[`kixx-dev cloudflare provision -e <env>`](cloudflare.md), which also sets
every required secret the Worker lacks. They take the same credentials as
provisioning (see [Credentials](cloudflare.md#credentials)) and a token with
the Workers permission listed there.

## Where the value comes from

One of three places, never an argument and never an environment variable:

1. **`--dotenv <file>`**: the `NAME=value` line of that file. A relative path
   is read from the directory you run the command in, not from the project
   directory you may pass as the last argument. The usual file is the
   environment's git-ignored `.env.<env>.secrets`, so run this from your
   project's root, as the commands `kixx-dev cloudflare provision` prints
   assume:

   ```sh
   kixx-dev secrets rotate -e production API_KEY --dotenv .env.production.secrets
   ```

2. **A masked prompt**, when stdin is a terminal: type the value twice.
   Nothing is shown as you type.
3. **stdin**, when it is not a terminal: everything up to its end, with one
   trailing line ending removed. Pipe it from a file or a password manager:

   ```sh
   kixx-dev secrets set -e production API_KEY < api-key.txt
   op read "op://Private/API key/credential" | kixx-dev secrets set -e production API_KEY
   ```

   Don't `echo` the value: it would sit in your shell history.

An empty value is refused. An error about a dotenv file names the file and
the line number, never a line's text.

The value is read last, after every check and every request to Cloudflare,
so you never type a secret into a command that is about to refuse.

## Which names

`NAME` must be a secret your app declares in `example.env.secrets` (required,
optional, or required outside development). To add one, declare it in a
manifest (`app/app.json` for your own app) and run `kixx-dev generate`.
Refused:

- a name that isn't declared, or isn't a name (letters, digits, and `_`, not
  starting with a digit). A name that fails is not printed: it may be a
  value typed in the wrong place;
- `BUILD_ID`, `ENVIRONMENT`, and `BRANCH`, which kixx-dev sets on every deploy;
- `DEPLOY_KEY_HASH`, the hash of the deploy key.
  [`kixx-dev deploy-key rotate`](deploy-key.md#kixx-dev-deploy-key-rotate)
  replaces it, with a new key, and `kixx-dev cloudflare provision` sets it
  when the Worker has none.

## The version check, and exit `22`

Changing a secret makes a new version of the Worker. So a secret change is
allowed only when the Worker serves its newest version: otherwise it could
put live a version someone uploaded without deploying. When the Worker
doesn't, the command exits `22` before it reads the value or the Worker's
secret names (Cloudflare lists the newest version's secrets). Deploy the
newest version in the Cloudflare dashboard, then run it again. A rollback
doesn't help: it never makes the served version the newest.

After a rollback there is a second way: run
`kixx-dev deploy -e <environment> --allow-downtime`. It uploads a new
version on top of the one being served, and that version is then the
newest. See
[Recovering a broken Worker](deploy.md#recovering-a-broken-worker). The
message names this command when the Worker serves one version to all of
its traffic, and leaves it out when the traffic is split between two.

[`kixx-dev deploy`](deploy.md) and
[`kixx-dev deploy-key rotate`](deploy-key.md#kixx-dev-deploy-key-rotate)
make the same check, and exit `22` too. Only `deploy` has the
`--allow-downtime` option.

After the change, the command says whether the new version is serving
(`deployed`). When it isn't, the secret takes effect at the next deploy,
and secret changes are refused until then.

When Cloudflare fails the read after the change, the command still exits
`0` and says so: the secret is set, so don't run it again. Check the
Worker's deployments in the Cloudflare dashboard.

## `--json`

`--json` never prompts: with a terminal on stdin and no `--dotenv`, the
command is refused. Pipe the value, or pass `--dotenv`.

```json
{"ok":true,"command":"secrets set","data":{"environment":"production","worker":"my-site","name":"API_KEY","action":"replaced","source":"stdin","versionId":"5f0c...","deployed":true}}
```

| Field | What it is |
| --- | --- |
| `environment`, `worker`, `name` | The environment, its Worker, and the secret's name. |
| `action` | `added` or `replaced`. |
| `source` | Where the value came from: `stdin`, `prompt`, or `dotenv`. Never the value. |
| `versionId` | The Worker's newest version after the change. `null` when the read after the change failed. |
| `deployed` | Whether the Worker serves that version. `null` when the read after the change failed. |

The exit-`22` envelope's `data` is `{ worker, latestVersionId, servedVersionIds }`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The secret was set. |
| `1` | Cloudflare answered with an error `kixx-dev` doesn't explain. Running it again is safe. |
| `2` | A refused name, no Worker, `rotate` of a secret that isn't set, no value, a mistake in a setting, Cloudflare refused the token, Cloudflare's rate limit, or no connection. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `22` | The Worker doesn't serve its newest version. |

See [commands.md](commands.md#exit-codes) for the whole table.
