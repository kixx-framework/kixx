# `kixx-dev env` — Environments

An environment is a named deployment of one git branch of your project.
`production` deploys `main`. A `staging` environment might deploy a
`staging` branch. Each environment is its own site, with its own data.

`development` is not one of them. It is the local environment that
[`kixx-dev dev`](dev.md) runs on your machine. It has no branch and no site,
and nothing is published to it.

[`kixx-dev env create`](#kixx-dev-env-create) sets one up, and
[`kixx-dev env list`](#kixx-dev-env-list) shows what you have.

## Where an environment is recorded

In your project's `.kixx/config.json`, under `app.environments.<name>`.
A project made with `kixx-dev new` starts with `production` on `main`, and
`kixx-dev env create` writes the rest for you:

```json
{
    "app": {
        "environments": {
            "production": {
                "branch": "main",
                "origin": "https://www.example.com"
            },
            "staging": {
                "branch": "staging",
                "origin": "https://staging.example.com"
            }
        }
    }
}
```

| Key | Value |
| --- | --- |
| `branch` | The git branch the environment deploys. `production` deploys `main` when none is recorded. Every other environment needs one. Two environments may deploy the same branch. |
| `origin` | The site origin: the address the deployed site answers at. An absolute `http:` or `https:` URL with no user name, password, path, query, or fragment. |

**Commit `.kixx/config.json`.** Your teammates and your CI jobs need the same
environments you have. It is the only file in `.kixx/` that belongs in git;
see [configuration.md](configuration.md#settings-the-two-kixx-layers).

An environment name is 1 to 32 lowercase letters, digits, and hyphens. It
starts with a letter and doesn't end with a hyphen: `production`, `staging`,
`preview-2`.

An environment also needs a section in your app's config files, and a
`.env.<name>` file. See [`kixx-dev env create`](#kixx-dev-env-create), which
writes all of it.

The same keys in `~/.kixx/config.json` are merged under your project's, so a
value recorded there shows up too. Record your project's environments in the
project's file: a teammate doesn't have your home directory.

## The deploy key

The commands that publish to an environment, such as
[`kixx-dev publish`](publish.md), prove who they are with its deploy key.
[`kixx-dev deploy-key generate`](deploy-key.md)
makes a key and the hash the server checks it against. A deploy key is a
secret, so it never goes in `config.json`. `kixx-dev` looks for it in two
places, in this order:

1. The `KIXX_DEPLOY_KEY` environment variable. Use this in CI, with a
   repository secret.
2. `app.environments.<name>.deployKey` in `.kixx/secrets.json`, in your
   project or in your home directory:

   ```json
   {
       "app": {
           "environments": {
               "production": {
                   "deployKey": "..."
               }
           }
       }
   }
   ```

There is no command-line option for the key: an argument ends up in your
shell history and in the process list.

Never commit `.kixx/secrets.json`.

## `kixx-dev env create`

```sh
kixx-dev env create [options] <name> [directory]
```

Sets up an environment in your project's files. It only writes files: it
runs no git command, creates no branch, and contacts no site. The project is
found from `directory`, or from the working directory when you pass none.

| Option | What it does |
| --- | --- |
| `--branch <branch>` | The git branch the environment deploys. Default: the environment's name, or `main` for `production`. |
| `--origin <url>` | The environment's site origin, such as `https://staging.example.com`. You can record it later. |

`kixx-dev env create staging` does five things:

1. **Records the environment** under `app.environments.staging` in your
   project's `.kixx/config.json`: its branch, and its site origin when you
   give one. The file is created when you have none, and every other key in
   it is kept.
2. **Adds `"staging": {}` to `node-config.jsonc`**, in `environments`. Your
   app refuses to start in an environment its config file doesn't define.
3. **Adds a `staging` block to `cloudflare-config.jsonc`**, when your project
   has that file. The block names the environment's own Worker,
   `<your app's name>-staging`, and its two KV namespaces. The namespace ids
   are placeholders (`replace-with-...-id`):
   [`kixx-dev cloudflare provision -e staging`](cloudflare.md) creates the
   namespaces and fills them in. Then it lists that command as a next step.
   When a plugin you installed keeps data on Cloudflare, the block also
   names that plugin's KV namespaces, D1 databases, and R2 buckets; see
   [Plugins](#plugins) below.
4. **Creates `.env.staging`** as a copy of `example.env`, for the
   environment's non-secret variables.
5. **Makes sure git ignores `.kixx/`, except `config.json`.** It adds
   `.kixx/*` and `!.kixx/config.json` to `.gitignore` when either line is
   missing, so a secret in `.kixx/secrets.json` can't be committed by
   accident. A project made with `kixx-dev new` has both lines already.

The two config files are edited in place. Your comments and every other
character of them stay as they are.

Then it tells you what is left to do, as commands for you to run:

```
$ kixx-dev env create staging --origin https://staging.example.com
Environment "staging": branch staging, site origin https://staging.example.com.

  updated    .kixx/config.json
  updated    node-config.jsonc
  updated    cloudflare-config.jsonc
  created    .env.staging
  unchanged  .gitignore

Next:

Commit the changes:
    git add .kixx/config.json node-config.jsonc cloudflare-config.jsonc .env.staging
    git commit -m "Set up the staging environment"

Create the "staging" branch, unless it exists, and push it:
    git branch staging
    git push -u origin staging

Keep the environment's deploy key in the KIXX_DEPLOY_KEY environment variable,
or at app.environments.staging.deployKey in .kixx/secrets.json. On Cloudflare,
provisioning makes one there when you have none, and sets its hash as the
Worker's DEPLOY_KEY_HASH secret. On a Node.js or Deno host, make one and set the
hash as DEPLOY_KEY_HASH in the server's secrets:
    kixx-dev deploy-key generate

Create the environment on Cloudflare:
    kixx-dev cloudflare provision -e staging

Note: Committing these changes gives the project a new code fingerprint. An
environment that is already running then refuses content-only publishes from the
new commit until its code is deployed again. On Cloudflare, "kixx-dev deploy -e
<environment>" does that. On a Node.js or Deno host, that means pre-staging the
content under a new build id and restarting the server with it.
```

In a project with no `cloudflare-config.jsonc`, the deploy key step says
only to make a key and set its hash in the server's secrets, and there is no
Cloudflare step.

Two environments may deploy the same branch:
`kixx-dev env create deno-host --branch main` sets up a second site that
deploys `main`, with its own origin, config sections, and `.env.deno-host`.

### Plugins

A plugin can declare Cloudflare resources of its own: the doc-store plugin
declares a D1 database, at the config section `DOCUMENT_STORE`. Each
environment has its own, so each environment's block must name it. When
`env create` adds an environment to `cloudflare-config.jsonc`, it reads your
installed plugins and writes those names too:

```jsonc
"staging": {
    "WORKER": { "name": "my-site-staging" },
    // ... the two KV namespaces ...
    "DOCUMENT_STORE": {
        "databaseName": "my-site-staging-document-store"
    }
}
```

- The name is the environment's Worker name, then the config section in
  lowercase with hyphens: `DOCUMENT_STORE` gives `-document-store`. You may
  change it before you provision.
- An R2 bucket's name ends with the bucket's own name in the plugin's
  config. A bucket the plugin marks as shared is one bucket for every
  environment: its name starts with your app's name, not the Worker's, so it
  is the same in every block. When another environment already records a name
  for it, `env create` uses that one. When they record different names,
  `env create` stops, lists them, and writes nothing: give them all the same
  name first.
- Only the name is written. The binding name comes from the plugin's own
  default, and [`kixx-dev cloudflare provision`](cloudflare.md) adds the id
  (`databaseId`, or `namespaceId` for a KV namespace) when it finds or
  creates the resource. An R2 bucket has no id.
- A project with no plugins, and a plugin that declares no KV namespace, D1
  database, or R2 bucket, add nothing.

**An environment that already exists is left as it is.** `env create` writes
a plugin's names only into a block it adds. The environments you had when
you installed the plugin got their names then:
[`kixx-dev add`](add.md#cloudflare-resource-names) writes them into every
environment the file has. When an environment still lacks one, run
`kixx-dev add <plugin>` again: it leaves the installed plugin alone and
fills in the missing name. `cloudflare provision` also tells you which
member to add, and suggests the same name.

### Run it again whenever you like

`env create` adds what is missing and leaves alone what is there. Run it a
second time and it reports every file `unchanged` and writes nothing. An
environment that already has a block in a config file keeps that block as it
is, [a plugin's resource names](#plugins) included.

It never overwrites a recorded value. When the environment already has a
branch or a site origin and you pass a different one, it stops, names the
file and the key, and writes nothing. To change a recorded value, edit
`.kixx/config.json`.

So this is how you record the site origin of `production`, which every
project already has:

```sh
kixx-dev env create production --origin https://www.example.com
```

### The note about the code fingerprint

The files `env create` writes are part of your project's code, and so is
`.kixx/config.json`. A commit that changes them has different code than the
one your sites are running. A site only accepts a content-only publish from
a commit with the code it runs, so after you commit, each running
environment refuses content-only publishes from the new commit until its
code is deployed again. On Cloudflare, run
[`kixx-dev deploy -e <environment>`](deploy.md). On a Node.js or Deno host,
deploy by pre-staging your content under a new build id and restarting the
server with it.

### When it stops

Each of these exits `2` and writes nothing:

- **The name.** A name that breaks the rule above. `development`, which
  every project has already. And `constructor`: an app can't read a config
  file with an environment of that name.
- **A branch or an origin that isn't valid**, given as an option or already
  recorded in `.kixx/config.json`. It doesn't repair a recorded value: edit
  the file.
- **A `.gitignore` line that ignores the whole directory**: `.kixx`,
  `.kixx/`, `/.kixx`, or `/.kixx/`. That line hides `.kixx/config.json` from
  git. Replace it with `.kixx/*` and `!.kixx/config.json`.
- **A config file it can't edit safely**, such as one with no `environments`
  object. It prints the block to add, so you can add it yourself.
- **A plugin whose `plugin.json` is not valid.** The message names the file
  and the problem.
- **A Worker name over 63 characters.** Shorten the environment's name, or
  the `name` in `cloudflare-config.jsonc`.

### `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr.

| Field | Value |
| --- | --- |
| `data.name` | The environment's name. |
| `data.branch` | The branch it deploys. |
| `data.origin` | Its site origin, or `null` when none is recorded. |
| `data.files` | One object for each file `env create` looked after, in the order above. A project with no `cloudflare-config.jsonc` has no entry for it. |
| `data.files[].path` | The file's path from the project's root, such as `.kixx/config.json`. |
| `data.files[].action` | `"created"`, `"updated"`, or `"unchanged"`. |
| `data.nextSteps` | What is left to do. Each entry is an instruction that ends with a colon, then one or more lines that each hold one command, indented four spaces. |
| `data.warnings` | Notes to read, such as the one about the code fingerprint. Empty when nothing changed. |

A plugin's resource names are part of `cloudflare-config.jsonc`, which is
listed in `data.files`. They have no field of their own.

New fields may be added. Fields are not removed or renamed.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The environment is set up. |
| `2` | One of the cases under "When it stops", or a settings file that is not a JSON object. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |

See [commands.md](commands.md#exit-codes) for the whole table.

## `kixx-dev env list`

```sh
kixx-dev env list [directory]
```

Lists your environments, each with its branch and its site origin. It takes
no options of its own. The project is found from `directory`, or from the
working directory when you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

```
$ kixx-dev env list
NAME        BRANCH   SITE ORIGIN
production  main     https://www.example.com
staging     staging  no site origin recorded
```

- `production` is always listed, first. It shows `main` when no branch is
  recorded for it.
- Every other environment in your settings follows, by name.
- `development` is never listed.
- A missing value shows as `no branch recorded` or `no site origin recorded`.

`env list` shows what is recorded and checks none of it. A branch or an
origin that is not valid is listed as it is written; the command that uses
it tells you what is wrong. It reads only your settings: it runs no git
command and contacts no site. It never prints a deploy key.

### `--json`

With `--json`, stdout holds one JSON object and the table goes to stderr.

| Field | Value |
| --- | --- |
| `data.environments` | One object for each environment, in the order above. |
| `data.environments[].name` | The environment's name. |
| `data.environments[].branch` | The recorded branch, `"main"` for `production` with none recorded, or `null`. |
| `data.environments[].origin` | The recorded site origin, or `null`. |

```
$ kixx-dev env list --json 2>/dev/null
{"ok":true,"command":"env list","data":{"environments":[{"name":"production","branch":"main","origin":"https://www.example.com"},{"name":"staging","branch":"staging","origin":null}]}}
```

New fields may be added to these objects. Fields are not removed or renamed.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The environments were listed. |
| `2` | A settings file exists but is not a JSON object. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |

See [commands.md](commands.md#exit-codes) for the whole table.
