# `kixx-dev dev` — Local Development

Runs your app on your own machine. `dev` starts your project's
`node-server.js` as a child process on a free port, and listens on its own
port in front of it. Your browser talks to `dev`, which forwards every
request to your app. When you change your app's code, the next request
restarts the app first. When you change a page, a template, or a static
asset, the next request just shows it.

```sh
kixx-dev dev [-p <port>] [-e <env>] [--dotenv <file>] [directory]
```

| Option | Description |
| --- | --- |
| `-p`, `--port` | Port for `dev` to listen on. An integer from 0 to 65535; default `2026`. `0` picks a free port. |
| `-e`, `--environment` | Application environment passed to `node-server.js`; default `development`. |
| `--dotenv` | Dotenv file passed to `node-server.js`. A relative path resolves against the current directory. |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found). Your app runs
with the project directory as its working directory.

Two mistakes stop `dev` before it starts: a project with no
`node-server.js`, and a port that is already in use. Choose another port
with `--port`.

Requests are forwarded with their original `Host` header, so hostname-based
routing in `virtual-hosts.js` works as it does in production.

## Restarts

`dev` watches the project directory. A change to your app's code marks the
app as changed, and logs one line:

```
[kixx-dev dev] change detected: app/app.js; restarting on next request
```

Nothing restarts until the next request arrives. That request stops the
running app (SIGTERM, then SIGKILL after 11 s), starts a new one, waits
until it accepts connections, and then is forwarded. Requests that arrive
meanwhile wait for the same restart.

**A change to one of these restarts the app:**

- Any file that is code: everything in the project that isn't in one of the
  lists below. That covers `app/`, `kixx/`, each plugin's code and its
  `plugin.json`, `virtual-hosts.js`, `node-server.js`, the generated
  registries, `node-config.jsonc`, `package.json`, and `deno.json`. The
  file's extension doesn't matter.
- `.env` and any `.env.*` file, including `.secrets` files, in any
  directory.

**A change to one of these doesn't:**

- Content: `pages/`, `templates/`, `static-assets/`, and `public/` at the
  top of the project, and each plugin's own pages, templates, and static
  assets directories.
- Tests and docs: `test/` and `docs/` at the top of the project, any `.md`
  file, such as `README.md`, and the project's `LICENSE`.
- Files for coding agents: `AGENTS.md`, `CLAUDE.md`, `.agents/`,
  `.claude/`, `.codex/`, `kixx/agents/`, and a plugin's `agents/`
  directory.
- `node_modules/` and any directory whose name starts with `.` (such as
  `.git/`, `.github/`, and `.kixx/`), at any depth.
- `data/` and `tmp/` at the top of the project.
- The app's `DATA_DIRECTORY`, when it is inside the project, except a dotenv
  file in it. `dev` reads it from the environment, else from the dotenv file
  the app reads, once when it starts.
- `kixx.lock.json`, `example.env`, and `example.env.secrets` at the top of
  the project.
- Any other file whose name starts with `.`, such as `.gitignore`,
  `.DS_Store`, or an editor's swap file.

Content needs no restart because a development server reads it from your
working tree: it renders your pages and assets as they are on disk, and
compiles them again when a content file changes. See
[Working-tree content in development](../kixx-app/configuration.md#working-tree-content-in-development).

Which files are code is decided by your project's own Kixx, with the same
rule it uses to tell a code change from a content change when you publish.
`dev` reads your plugins' manifests to learn where their content lives, and
reads them again when a `plugin.json` changes. If a manifest can't be read,
`dev` logs a warning and keeps running; until the manifest is fixed, a
change to a plugin's content restarts the app like a change to its code.

## Error page

When your app is unavailable, every request gets a `502` HTML page with
`cache-control: no-store`. The page shows the reason and your app's recent
output, such as a stack trace.

- **Failed start.** The app exited before accepting connections, or did not
  accept connections within 10 s. `dev` does not retry on every request. Fix
  the error and save the file; the next request retries.
- **Crash.** A running app exited on its own. The next request starts a new
  one.

## Runtimes

Your app runs on the same runtime as `kixx-dev`:

- Node.js: `node <project>/node-server.js ...`
- Deno: `deno run -A <project>/node-server.js ...`

On Deno, `kixx-dev` needs `--allow-run` to start the child, and the child
gets full access (`-A`). The install command grants it. Whether your app's
own dependencies, such as `node:sqlite`, work under Deno is up to your app.

## Stopping

Ctrl-C stops `dev` and your app together. Your app is in the same process
group, so it receives the terminal's SIGINT directly.

## `--json`

With `--json`, stdout stays silent while `dev` runs, and log lines and your
app's output go to stderr. When `dev` stops, stdout gets one object whose
`data` is `{ "port", "environment" }`. See
[commands.md](commands.md#--json).

## Limitations

- No browser live reload. Reload the page yourself.
- No WebSocket (`upgrade`) proxying.
- A `--dotenv` file outside the project directory is not watched. Stop and
  start `dev` after changing it.
- Content shows without a restart only where the working tree is served,
  which is the `development` environment. In another environment the app
  serves a published Release.
- After you change `DATA_DIRECTORY`, stop and start `dev`, so it ignores
  the new directory.
- After you change dependencies, the app restarts, but nothing is installed
  for you. Run your package manager first.
- Windows is untested.
