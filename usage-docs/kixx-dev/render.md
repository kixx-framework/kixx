# `kixx-dev render` — Render One Page

Prints the HTML your project's working tree renders for one page. Use it to
see what a page, a template, or a partial you just changed turns into,
without starting a server or opening a browser.

```sh
kixx-dev render [--base-template <name>] [-e <env>] [--dotenv <file>] <path> [directory]
```

| Argument or option | Description |
| --- | --- |
| `path` | The page's URL path, starting with `/`: `/` or `/about`. A query string is allowed. |
| `--base-template` | The base template to render the page in: the name of a file in `templates/base/`. Default `default.html`. |
| `-e`, `--environment` | Application environment; default `development`. `NODE_ENV` in your shell is not used. |
| `--dotenv` | Dotenv file your app reads. Relative paths resolve against the current directory. |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

## What is rendered

The page at `path` inside its base template, from the files on disk, as a
visitor's first request for it would get it: a full HTML document.

No route handler and no middleware runs. So `render` shows what your content
renders to, not what a handler adds: the page gets no props from your code,
and a page that needs them renders as it does without them. To see a page
with your handlers, run [`kixx-dev dev`](dev.md) and request it.

`render` reads content and writes nothing: no cache, no data file.

## How your app is loaded

`render` boots your app inside its own process, with the boot code in your
project's `kixx/` directory, and shuts it down again before it exits. It
does not listen on a port.

- Your app's and your plugins' `register` and `initialize` hooks run.
  Their `start` hooks never run. Their `stop` hooks do.
- Your app's log lines are not printed. If `render` fails unexpectedly, they
  are written to stderr before the error.
- It needs what `kixx-dev dev` needs: the generated files (run
  `kixx-dev generate` in a project that has never been generated),
  `node-config.jsonc`, and every secret your app requires in the
  environment.
- Nothing listens, so `PORT` is not read.
- It works only where the working tree is served, which is the development
  environment. See [working-tree content in
  development](../kixx-app/configuration.md#working-tree-content-in-development).

Your app's code runs with the permissions `kixx-dev` itself has. On Deno
that is less than `kixx-dev dev` gives your app, which runs it as a child
process with full access. So code that needs more than `kixx-dev` was
granted fails under `render`, though it runs under `dev`.

On Node.js 24, Node itself prints an `ExperimentalWarning` about SQLite on
stderr when your app's data stores load. It is not an error, and stdout is
not affected.

## What it prints

The HTML, exactly as rendered, and nothing else. So you can write it to a
file or search it:

```
$ kixx-dev render /
<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Welcome to Kixx</title>
    <meta name="description" content="A new Kixx app.">
    <link rel="stylesheet" href="/assets/hrsueyxrif4xvejgi2iuejyeve/site.css">
</head>
<body>
    <h1>Welcome to Kixx</h1>
<p>This page is <code>pages/page.html</code>. Edit it, and add pages beside it.</p>
<p><a href="/about">About</a></p>

</body>
</html>
```

```sh
kixx-dev render /about > about.html
kixx-dev render / | grep '<title>'
```

## Failures

Each of these exits `2`, with a message and no stack.

| What happened | `error.code` |
| --- | --- |
| The page, or its base template, has content problems. The problems are listed, grouped by file. | `ContentProblems` |
| There is no page at `path`. `kixx-dev check` lists the pages. | `PageNotFoundError` |
| `path` does not start with `/`, or the base template does not exist or is not a template name. | `UsageError` |
| The environment does not serve the working tree, or its config sets `CONTENT_STORE.workingTree` to `false`. | `UsageError` |
| A required secret is missing, a dotenv or config file can't be read, or the config has no section for the environment. | `OperationalError` |
| `node-registry.generated.js` or `app/app.js` is missing. | `UsageError` |

A page whose template does not compile:

```
$ kixx-dev render /about
The page "/about" can't be rendered: its content has 1 problem(s)

pages/about/page.html
  template-syntax-error: Failed to close block opened in pages/about/page.html on line 1
```

A page that does not exist:

```
$ kixx-dev render /nope
The project has no page at "/nope". Run "kixx-dev check" to list the pages.
```

An error thrown by your own code, while it loads, boots, or renders (a
template helper that throws, for example) exits `1` and is printed with its
stack, which names the file and line.

Fix content problems with [`kixx-dev check`](check.md), which reports the
problems of every page at once.

## `--json`

With `--json`, stdout holds one JSON object. The HTML is also written to
stderr, like everything a command prints for a person; add `2>/dev/null`
when you want only the object.

| Field | Value |
| --- | --- |
| `data.pathname` | The pathname of the page that was rendered, without the query string. |
| `data.baseTemplate` | The base template it was rendered in. |
| `data.html` | The HTML, exactly as rendered. |

A page that rendered (exit `0`):

```
$ kixx-dev render / --json 2>/dev/null
{"ok":true,"command":"render","data":{"pathname":"/","baseTemplate":"default.html","html":"<!doctype html>\n<html lang=\"en\">\n<head>\n    <meta charset=\"utf-8\">\n    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n    <title>Welcome to Kixx</title>\n    <meta name=\"description\" content=\"A new Kixx app.\">\n    <link rel=\"stylesheet\" href=\"/assets/hrsueyxrif4xvejgi2iuejyeve/site.css\">\n</head>\n<body>\n    <h1>Welcome to Kixx</h1>\n<p>This page is <code>pages/page.html</code>. Edit it, and add pages beside it.</p>\n<p><a href=\"/about\">About</a></p>\n\n</body>\n</html>\n"}}
```

A page with content problems (exit `2`). `error.problems` holds each problem
as `{ "code", "message", "filepath" }` and the fields of its code, and
`error.pathname` is the page:

```
$ kixx-dev render /about --json 2>/dev/null
{"ok":false,"command":"render","error":{"code":"ContentProblems","exitCode":2,"message":"The page \"/about\" can't be rendered: its content has 1 problem(s)","problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}],"pathname":"/about"}}
```

New fields may be added to these objects. Fields are not removed or renamed.
