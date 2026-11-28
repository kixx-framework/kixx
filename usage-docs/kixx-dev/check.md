# `kixx-dev check` — Check Your Content

Compiles your project's content as it is on disk and lists every problem and
every page. Run it before you publish, and after you change a page, a
template, or a static asset.

```sh
kixx-dev check [directory]
```

It takes no options of its own. The project is found from `directory`, or
from the working directory when you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

## What is checked

`check` runs the content compiler in your project's own `kixx/` directory
over your pages, templates, static assets, and public files, and over the
content of every installed plugin. It is the same compiler that builds a
Release, so content that passes here passes there.

The compiler compiles every template and checks what it can see without
running your app. It renders nothing, loads none of your app's code, and
needs no config and no secrets. See [what the checks catch and what they
don't](../kixx-app/content.md#what-the-checks-catch), and
[every problem code](../../kixx/content-compiler/README.md#problem-codes).

`check` reads your files and writes nothing. To see what one page renders
to, use [`kixx-dev render`](render.md).

## What it prints

Three things, in this order:

1. **Every page**, by URL path. A page with problems shows how many.
2. **Unmatched files**, when there are any: files in a content directory
   that no content rule matched, such as a `README.md` in `templates/`.
   They are information. They never fail the check.
3. **Every problem**, grouped by file, each as its code and its message.
   Then one line with the count.

A project with no problems:

```
$ kixx-dev check
2 pages:
  /
  /about

No problems found.
```

The same project with an unclosed block in `pages/about/page.html`, and a
`README.md` in `templates/`:

```
$ kixx-dev check
2 pages:
  /
  /about  (1 problem)

1 file matches no content rule (information, not a problem):
  templates/README.md

pages/about/page.html
  template-syntax-error: Failed to close block opened in pages/about/page.html on line 1

1 problem found.
Content check failed: 1 problem. Fix it and run "kixx-dev check" again.
```

The last line goes to stderr. Everything above it goes to stdout.

A template reports its first syntax error only, so fixing one problem can
reveal the next. Run `check` again until it passes.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No problems. Unmatched files alone still exit `0`. |
| `10` | The check found at least one problem. `error.code` is `ContentCheckFailed`. |
| `2` | The content could not be compiled at all: a manifest is invalid, for example. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |

See [commands.md](commands.md#exit-codes) for the whole table.

## `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr. The report is in `data`, whether the check passes or fails.

| Field | Value |
| --- | --- |
| `data.problemCount` | The number of problems: the length of `data.problems`. |
| `data.problems` | Every problem, once. Each is `{ "code", "message", "filepath" }`. A problem in a page's own files also has `page`, and some codes add fields of their own, such as `line`. `filepath` is a path from the project root. |
| `data.pages` | Every page, sorted by `pathname`. Each is `{ "pathname", "problems" }`. `problems` is empty for a page with none. |
| `data.unmatchedFiles` | Paths from the project root of the files no content rule matched. |

A page's `problems` holds the problems in its own files and in every global
partial it includes. So a problem can appear under more than one page, and a
problem in a base template or a static asset appears under no page. Count
problems with `data.problemCount`, not by adding up the pages.

A check that passes (exit `0`):

```
$ kixx-dev check --json 2>/dev/null
{"ok":true,"command":"check","data":{"problemCount":0,"problems":[],"pages":[{"pathname":"/","problems":[]},{"pathname":"/about","problems":[]}],"unmatchedFiles":[]}}
```

A check that fails (exit `10`). `ok` is `false`, `error.problems` holds the
problems, and `data` is the same report a passing check returns:

```
$ kixx-dev check --json 2>/dev/null
{"ok":false,"command":"check","error":{"code":"ContentCheckFailed","exitCode":10,"message":"Content check failed: 1 problem. Fix it and run \"kixx-dev check\" again.","problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}]},"data":{"problemCount":1,"problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}],"pages":[{"pathname":"/","problems":[]},{"pathname":"/about","problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}]}],"unmatchedFiles":["templates/README.md"]}}
```

New fields may be added to these objects. Fields are not removed or renamed.
