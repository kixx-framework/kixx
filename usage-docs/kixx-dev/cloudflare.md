# `kixx-dev cloudflare provision` — Set Up an Environment on Cloudflare

```sh
kixx-dev cloudflare provision -e production [directory]
```

`directory` is any directory in the project; it defaults to the current one.

`kixx-dev cloudflare provision` creates or verifies everything one
environment needs on Cloudflare, through the Cloudflare API:

- the environment's Worker,
- the KV namespaces core and your plugins declare,
- the D1 databases your plugins declare, such as doc-store's,
- the R2 buckets your plugins declare, and any you add to their config,
- the deploy key hash and every required secret,
- workers.dev, and
- the custom domain your site origin names.

It checks everything first and changes nothing until every check has passed.
It never deletes or replaces anything, and it is safe to run again: a second
run finds what the first one made and reports it as verified.

It doesn't deploy your code: [`kixx-dev deploy`](deploy.md) does. Until the
first deploy, the Worker answers every request with a placeholder (see
[The placeholder](#the-placeholder)).

## What you need

- **An environment set up in your files** with
  [`kixx-dev env create`](env.md#kixx-dev-env-create). `production` is set up
  in every new project. The environment's block in `cloudflare-config.jsonc`
  names its Worker, its KV namespaces, its D1 databases, and its R2 buckets.
- **A Cloudflare account with a workers.dev subdomain.** It is a public name
  for your whole account, so you choose it in the Cloudflare dashboard
  (Workers & Pages) before the first run.
- **An API token** with the permissions [below](#the-api-token).
- **R2 enabled on the account**, when an installed plugin declares an R2
  bucket. Enable it in the Cloudflare dashboard before the first run. When it
  isn't, provisioning stops and says so.
- **Your account id.** See [Credentials](#credentials).
- **For a custom domain**, the domain's zone in the same Cloudflare account,
  with its setup finished (the zone is active).

## Credentials

| What | Where | Read first |
| --- | --- | --- |
| The API token | `cloudflare.apiToken` in `.kixx/secrets.json` (your project's, or the one in `~/.kixx/`) | The `CLOUDFLARE_API_TOKEN` environment variable |
| The account id | `accountId` in `cloudflare-config.jsonc` | The `CLOUDFLARE_ACCOUNT_ID` environment variable |

The token is a secret: `kixx-dev` never prints it, and git ignores
`.kixx/secrets.json`. In CI, store it as the `CLOUDFLARE_API_TOKEN` secret.

The account id is not a secret. Find it in the Cloudflare dashboard (Account
home, or the right-hand column of a domain's overview) and paste it in place
of `replace-with-account-id`. Or set `CLOUDFLARE_ACCOUNT_ID`: when
`cloudflare-config.jsonc` records none, provisioning records it there, so
CI needs only the token. A recorded id is never overwritten. When the
variable holds a different one, that run uses the variable and prints a
note.

### The API token

Create a token at <https://dash.cloudflare.com/profile/api-tokens> with:

- Account / Workers / Admin. It creates the Worker. Once the Worker exists,
  Editor (or "Workers Scripts Edit" in older templates) is enough.
- Account / Workers KV Storage / Edit.
- Account / D1 / Edit, when an installed plugin declares a D1 database
  (the doc-store plugin does). The API calls it "D1 Write".
- Account / Workers R2 Storage / Edit, when an installed plugin declares an
  R2 bucket. The API calls it "Workers R2 Storage Write".
- For each zone a custom domain uses:
  - Zone / Workers Routes / Edit
  - Zone / Zone / Read
  - Zone / DNS / Read

When Cloudflare refuses the token, `kixx-dev` says whether it was rejected
or lacks a permission, where the token and the account id came from, and
this list.

## What it does, in order

1. **Checks your files.** The environment's block in
   `cloudflare-config.jsonc`, the Worker's name, every KV, D1, and R2
   block, every binding name, the credentials, the secret names in
   `example.env.secrets`, and the site origin. See
   [What it refuses](#what-it-refuses).
2. **Reads your account.** The workers.dev subdomain, the Worker and its
   secret names, the KV namespaces, the D1 databases (only when a plugin
   declares one), each R2 bucket your config names, the Durable Object
   namespaces, and for a custom domain its zone, the Worker attached to it, and its DNS records.
3. **Decides, and refuses what would fail.** Last, it reads the values of
   the required secrets the Worker lacks (see
   [Secrets](#secrets)). Nothing has been changed yet.
4. **Saves a new deploy key**, only when it has to make one (see
   [The deploy key](#the-deploy-key)).
5. **Makes the changes on Cloudflare:** the KV namespaces, the D1 databases,
   the R2 buckets, the Worker or its secrets, workers.dev, then the custom domain.
6. **Writes your files:** the namespace and database ids (and `accountId`) into
   `cloudflare-config.jsonc`, and a workers.dev site origin into
   `.kixx/config.json`. Comments and every other character of
   `cloudflare-config.jsonc` stay as they are.

Then it prints every item with what it did (created, adopted, set, enabled,
attached, recorded, or verified), the files it changed, and what to do next.

## The placeholder

When the environment has no Worker (or one with no code), provisioning
creates it with a small placeholder that answers every request with
`503` and `This site has not been deployed yet.` The first deploy replaces
it. A Worker that has code is never replaced. A Worker that lists no version
but has a deployment is refused: deploy its code again, or delete it.

## The deploy key

The Worker holds the hash of the environment's deploy key as the
`DEPLOY_KEY_HASH` secret. When the Worker lacks it, provisioning uses the
key in `KIXX_DEPLOY_KEY`, else `app.environments.<env>.deployKey` in
`.kixx/secrets.json`. With neither, it makes a new key and saves it in your
project's `.kixx/secrets.json`, before it changes anything on Cloudflare, so
a run that fails later never loses it. It makes sure `.gitignore` ignores
`.kixx/` (except `config.json`) first, and leaves the file readable only by
you. Keep a copy of the key, and store it in CI as the `KIXX_DEPLOY_KEY`
secret. The key is never printed.

When a run fails after it saved a new key, the error says so. The next run
uses the saved key and no longer mentions it, so copy it to CI then.

A Worker that has `DEPLOY_KEY_HASH` is left alone. To replace the key, run
[`kixx-dev deploy-key rotate`](deploy-key.md#kixx-dev-deploy-key-rotate).
See [deploy-key.md](deploy-key.md) for what the key is for.

## Secrets

`example.env.secrets` lists the secrets your app declares. Every required
secret, and every `# @required-outside-development` secret, that the Worker
lacks is set in the same run. Put one `NAME=value` line for each in
`.env.<env>.secrets`, such as `.env.production.secrets`, in your project.
Git ignores that file. On a terminal, provisioning asks for each value the
file doesn't hold, with a masked prompt, twice. Without a terminal, or with
`--json`, a missing value is refused before anything changes, naming each
missing secret and the line to add.

- A secret that is already set on the Worker is never changed. A value for
  it in the file is not sent, and the output says so.
- Optional secrets are never set. The output names the ones the Worker
  lacks, each with the [`kixx-dev secrets set`](secrets.md) command that sets
  it.
- To replace a secret that is set, use
  [`kixx-dev secrets rotate`](secrets.md); the output lists that command for
  each value it left unused in `.env.<env>.secrets`.
- A secret on the Worker that your app doesn't declare is listed as a note,
  and never deleted.

On an existing Worker, the secrets go in one change, and only when the
Worker serves its newest version: a secret change makes a new version, and
must not put live a version someone uploaded without deploying. Otherwise
provisioning exits `22`; deploy the newest version in the Cloudflare
dashboard, then run it again. A rollback doesn't help: it never makes the
served version the newest. After a rollback, you can instead run
`kixx-dev deploy -e <env> --allow-downtime`, which uploads a new version
on top of the one being served; see
[Recovering a broken Worker](deploy.md#recovering-a-broken-worker). When the new
version isn't serving after the change, a note says so: the secrets take
effect at the next deploy, and secret changes are refused until then.

## workers.dev and the site origin

Every environment's Worker is served on workers.dev, at
`https://<worker>.<your subdomain>.workers.dev`, with or without a custom
domain. You can turn it off in the dashboard.

When no site origin is recorded for the environment, provisioning records
that address as `app.environments.<env>.origin` in your project's
`.kixx/config.json`, so `kixx-dev publish` can find the site. A recorded
workers.dev origin must be that address. An origin with a port is refused.

## Custom domains

When the site origin's host isn't under `workers.dev`, such as
`https://www.example.com`, that host becomes the Worker's custom domain.
Record it before the first run, with
`kixx-dev env create <env> --origin <url>`. Provisioning refuses, before
changing anything:

- a host in no zone of the account, or in a zone that isn't active;
- a host that is another Worker's custom domain;
- a host that has a DNS record of any type. Attaching it could take over a
  site that is live there. Remove the records in the dashboard first;
  Cloudflare creates the record the Worker needs.

After it attaches the host, Cloudflare issues its certificate, which may take
a few minutes. To add more hostnames, use the dashboard.

## KV namespaces

Each KV namespace's block names it: `namespaceName` is the namespace's title
in your account, and `namespaceId` its id. `kixx-dev new` and
`kixx-dev env create` write both, with a `replace-with-...-id` placeholder
for the id. Provisioning finds the namespace with that title, or creates it,
and writes its id in place of the placeholder.

It refuses:

- a block with no `namespaceName`. Add one, unique in your account;
- a recorded id the account doesn't have, or whose namespace has another
  title. Replace it with the right id, or put back the `replace-with-`
  placeholder to have it found or created by name;
- two blocks with the same name or id, or a name, id, or Worker name that
  another environment's block also records. Each environment has its own.

## D1 databases

A plugin that keeps its data in SQL declares a D1 database, and its block in
each environment names it: `databaseName` is the database's name in your
account, and `databaseId` its id. For the doc-store plugin the block is
`DOCUMENT_STORE`.

[`kixx-dev add`](add.md#cloudflare-resource-names) writes the block, with
the name only, into every environment your project has when you install the
plugin. [`kixx-dev env create`](env.md#plugins) writes it when it adds an
environment to a project that has the plugin installed:

```jsonc
"DOCUMENT_STORE": {
    "databaseName": "my-site-document-store"
}
```

The name is the environment's Worker name, then the config section in
lowercase with hyphens. Provisioning finds the database with that name, or
creates it, and adds its id to the block:

```jsonc
"DOCUMENT_STORE": {
    "databaseName": "my-site-document-store",
    "databaseId": "4b2e..."
}
```

`bindingName` comes from the plugin's default (`DOCUMENT_STORE`), so the
block needs it only to change it. [`kixx-dev deploy`](deploy.md) binds the
database to the Worker under `bindingName`.

A plugin's own KV namespace works the same way: `add` and `env create`
write its `namespaceName`, and provisioning adds its `namespaceId`.

It refuses:

- no block, or a block with no `databaseName`. Run
  [`kixx-dev add <plugin>`](add.md#run-it-again-whenever-you-like) again:
  it fills in the name in every environment that lacks one. Or add the name
  yourself, unique in your account; the message suggests the one `add`
  writes. A name is letters, digits, `_`, and `-`, starting with a letter
  or a digit;
- a recorded id the account doesn't have, or whose database has another
  name. Replace it with the right id, or put back the `replace-with-`
  placeholder to have it found or created by name;
- two blocks with the same name or id, or a name or id that another
  environment's block also records. Each environment has its own database.

A project whose plugins declare no D1 database makes no D1 request, so its
token needs no D1 permission.

## R2 buckets

A plugin that keeps files declares a map of R2 buckets. Each member of the map
is one bucket: `bindingName` is the name your Worker sees it under, and
`bucketName` is its name in your account. For a plugin that declares a `files`
bucket and a shared `media` bucket at `ALBUMS.buckets`:

```jsonc
"ALBUMS": {
    "buckets": {
        "files": { "bucketName": "my-site-files" },
        "media": { "bucketName": "my-site-media" }
    }
}
```

[`kixx-dev add`](add.md#cloudflare-resource-names) and
[`kixx-dev env create`](env.md#plugins) write each `bucketName`. The
`bindingName` comes from the plugin's default.

Provisioning asks Cloudflare for each bucket by its name. One that exists is
used as it is and reported as verified; one that doesn't is created, in
Cloudflare's default location and jurisdiction. A bucket has no id, so
nothing is written to `cloudflare-config.jsonc`.
[`kixx-dev deploy`](deploy.md) binds each bucket to the Worker under its
`bindingName`.

**A shared bucket.** Each environment has its own buckets, except one the
plugin marks shared. That is one bucket for every environment, so every
environment records the same name, which starts with your app's name rather
than the Worker's. The first environment you provision creates it, and the
others report it as verified. Provisioning's output says which bucket is
shared. To use another name, change it in every environment.

**A bucket of your own.** Add a member to the map, in each environment that
needs it, with a `bindingName` and a `bucketName`:

```jsonc
"reports": {
    "bindingName": "REPORTS_BUCKET",
    "bucketName": "my-site-reports"
}
```

It refuses:

- a map, or a member of one, that isn't an object;
- a member with no `bindingName`, which you must write for a bucket of your
  own;
- a member with no `bucketName`, or a `replace-with-` placeholder; the
  message suggests a name;
- a `bucketName` that isn't 3 to 63 lowercase letters, digits, and hyphens,
  or that starts or ends with a hyphen;
- two buckets with the same name, or a name another environment's block also
  records, unless the bucket is shared;
- a shared bucket that another environment's block records under a different
  name.

[`kixx-dev deploy`](deploy.md) refuses the same things.

When Cloudflare refuses to create a bucket, the run stops with Cloudflare's
own message. Run it again after fixing the cause: the buckets already made are
reported as verified, and the rest are created.

A project whose config names no R2 bucket makes no R2 request, so its token
needs no R2 permission.

## Durable Objects

Durable Object classes are created by Cloudflare when your code is first
deployed. Provisioning checks each binding name and reports each class as
verified (the Worker has it) or "created when the code is first deployed".

A deploy deletes the classes that `WORKER.deletedDurableObjects` names. See
[Retiring a Durable Object class](deploy.md#retiring-a-durable-object-class).

## What it never does

It never deletes or renames anything, never replaces a Worker's code, never
changes a secret that is set, and never touches another environment's
Worker, namespaces, databases, or buckets, except that a shared bucket belongs
to every environment.

## After it runs

Commit what it changed. `cloudflare-config.jsonc` and `.kixx/config.json`
are code: committing them gives the project a new code fingerprint, so
content-only publishes to the environment are refused until the code of
that commit is deployed. Push the commit, then run
[`kixx-dev deploy -e <environment>`](deploy.md). `.kixx/secrets.json` is
never committed.

## A project made for Node.js only

A project made with `kixx-dev new --targets node` has no
`cloudflare-config.jsonc`, so provisioning refuses it. To deploy it to
Cloudflare, make a project with `kixx-dev new --targets cloudflare`, copy its
`cloudflare-config.jsonc` and `cloudflare-server.js` into yours, change the
names in `cloudflare-config.jsonc` to your app's, and run
`kixx-dev generate`.

## What it refuses

Every refusal happens before anything changes, and says what to fix:

- no `cloudflare-config.jsonc`, or no block for the environment in it;
- no token, a token with a space in it, no account id, or one that isn't
  32 lowercase hexadecimal characters;
- a `WORKER.name` that is a placeholder, longer than 63 characters, or not
  lowercase letters, digits, and hyphens;
- a `WORKER.deletedDurableObjects` that isn't a list of class names, names one
  twice, or names a class that Kixx or an installed plugin still declares;
- a binding name that is reserved (`BUILD_ID`, `ENVIRONMENT`, `BRANCH`), malformed, or
  used twice;
- the KV, D1, R2, workers.dev, custom domain, and secret cases above;
- a `cloudflare-config.jsonc` it can't edit safely; it shows the members to
  add by hand.

## `--json`

`--json` never prompts. Its `data` holds what was done to each item:
`worker`, `kvNamespaces`, `d1Databases`, `r2Buckets`, `durableObjects`,
`secrets`, `workersDev`, `customDomain`, and `origin`, then `files`, `nextSteps`, and `warnings`. It
never holds the token, a deploy key, a hash, or a secret value.

```json
{"ok":true,"command":"cloudflare provision","data":{"environment":"production","accountId":"0123456789abcdef0123456789abcdef","worker":{"name":"my-site","action":"verified"},"kvNamespaces":[{"owner":"kixx","config":"KEY_VALUE_STORE","bindingName":"KEY_VALUE_STORE","namespaceName":"my-site-key-value-store","namespaceId":"9f1c...","action":"verified"}],"d1Databases":[{"owner":"doc-store","config":"DOCUMENT_STORE","bindingName":"DOCUMENT_STORE","databaseName":"my-site-document-store","databaseId":"4b2e...","action":"created"}],"durableObjects":[{"owner":"kixx","className":"ContentAddressableIndexStore","config":"CONTENT_STORE.durableObject","bindingName":"CA_STORE_DURABLE_OBJECT","status":"pending"}],"secrets":{"deployKeyHash":"verified","deployKeySource":null,"set":[],"unchangedFromFile":[],"optionalNotSet":[],"extra":[],"versionId":null,"deployed":null,"readBackFailed":false},"workersDev":{"url":"https://my-site.acme.workers.dev","action":"verified"},"customDomain":null,"origin":{"value":"https://my-site.acme.workers.dev","action":"unchanged"},"files":[],"nextSteps":[],"warnings":[]}}
```

The schema is in the devkit's [commands README](../../devkit/commands/README.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything was created or verified. |
| `1` | Cloudflare answered with an error `kixx-dev` doesn't explain. Running it again is safe. |
| `2` | A mistake in a setting or a file, a refusal above, Cloudflare refused the token, Cloudflare's rate limit (wait about five minutes), or no connection. Nothing was changed when it was a refusal. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `22` | The Worker doesn't serve its newest version, so a secret change would put that version live. |

See [commands.md](commands.md#exit-codes) for the whole table.
