# `kixx-dev env` — Environments

An environment is a named deployment of one git branch of your project.
`production` deploys `main`. A `staging` environment might deploy a
`staging` branch. Each environment is its own site, with its own data.

`development` is not one of them. It is the local environment that
[`kixx-dev dev`](dev.md) runs on your machine. It has no branch and no site,
and nothing is published to it.

## Where an environment is recorded

In your project's `.kixx/config.json`, under `app.environments.<name>`:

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

The same keys in `~/.kixx/config.json` are merged under your project's, so a
value recorded there shows up too. Record your project's environments in the
project's file: a teammate doesn't have your home directory.

## The deploy key

The commands that publish to an environment prove who they are with its
deploy key. They are not available in this version yet; see
[commands.md](commands.md). A deploy key is a secret, so it never goes in
`config.json`. `kixx-dev` looks for it in two places, in this order:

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
