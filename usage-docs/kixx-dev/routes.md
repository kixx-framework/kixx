# `kixx-dev routes` — List Your Routes

Prints your project's route table: every route, in the order the router
tries them, with each target's methods, name, and handlers.

```sh
kixx-dev routes [directory]
```

It takes no options of its own. The project is found from `directory`, or
from the working directory when you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

## What is listed

`routes` reads the virtual hosts your project's `virtual-hosts.js` exports,
which include the routes of every installed plugin. For each virtual host it
lists every route, and for each route every target: the HTTP methods it
answers, and the names of the functions that run.

Nested routes are listed flat, as the router sees them: a child's name is
`parent/child`, its pattern is the parent's pattern followed by its own, and
it runs its parents' middleware around its own.

**Page URLs are not routes.** One catch-all route serves every page, so a
new page adds no route. To list your pages, run
[`kixx-dev check`](check.md).

## How your app is loaded

`routes` imports your `virtual-hosts.js` into its own process, with the
routes modules and handler modules that file imports. It does not start your
app: nothing is booted, no plugin hook runs, no config or dotenv file is
read, and no secret is needed. It needs `routes.generated.js`, so run
`kixx-dev generate` first in a project that has never been generated.

What that means for failures:

| What happened | Exit | `error.code` |
| --- | --- | --- |
| A route or virtual host is invalid: a route with no pattern, for example. The message says what is wrong. | `2` | `ValidationError` |
| The project has no `virtual-hosts.js`. | `2` | `UsageError` |
| `virtual-hosts.js`, or a module it imports, throws while it loads: a syntax error, or an import of a file that doesn't exist. The error is printed with its stack, which names the file and line. | `1` | `UnexpectedError` |

A pattern is listed as you wrote it. `routes` checks that every route and
target is well formed, but it does not compile the patterns, so a pattern
with a mistake in its syntax is listed here and fails when your app starts.

## What it prints

One heading for each virtual host, with the hostname or the hostname pattern
it answers on. Then one line for each target, with four columns:

1. The HTTP methods, separated by commas.
2. The route's pattern.
3. The target's name, with its route's name in front. This is the name your
   logs and errors show.
4. What runs for a request, in order: the route's inbound middleware, then
   the target's request handlers. A function with no name shows as
   `(anonymous)`.

Lines are not wrapped, so each target can be found with `grep`. This is a
new project with no plugins:

```
$ kixx-dev routes
kixx-app  (hostname *)
  GET,HEAD  /assets/:hash/*pathname                          fingerprinted-assets/serve-asset        staticAssetRequestHandler
  GET       /publishing-api/v1{/}                            publishing-api/discovery/get            requireDeployKey -> getDiscovery
  POST      /publishing-api/v1/objects/status                publishing-api/object-status/post       requireDeployKey -> getObjectStatus
  PUT       /publishing-api/v1/objects/:objectId             publishing-api/object/put               requireDeployKey -> putObject
  POST      /publishing-api/v1/releases/validation           publishing-api/release-validation/post  requireDeployKey -> validateRelease
  GET       /publishing-api/v1/releases{/}                   publishing-api/releases/get             requireDeployKey -> listReleases
  POST      /publishing-api/v1/releases{/}                   publishing-api/releases/post            requireDeployKey -> createRelease
  GET       /publishing-api/v1/releases/:releaseId/manifest  publishing-api/release-manifest/get     requireDeployKey -> getReleaseManifest
  GET       /publishing-api/v1/releases/:releaseId           publishing-api/release/get              requireDeployKey -> getRelease
  GET       /publishing-api/v1/builds{/}                     publishing-api/builds/get               requireDeployKey -> listBuilds
  GET       /publishing-api/v1/builds/:buildId/activations   publishing-api/build-activations/get    requireDeployKey -> listBuildActivations
  GET       /publishing-api/v1/builds/:buildId               publishing-api/build/get                requireDeployKey -> getBuild
  PUT       /publishing-api/v1/builds/:buildId               publishing-api/build/put                requireDeployKey -> putBuild
  GET,HEAD  *                                                catch-all/serve-content                 staticAssetRequestHandler -> hyperviewPageHandler
```

Outbound middleware and error handlers are not in the text. They are in the
`--json` output.

## `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr. `data.virtualHosts` is a list of virtual hosts, in the order the
router tries them.

A virtual host:

| Field | Value |
| --- | --- |
| `name` | The virtual host's name. When it has none, its hostname or its pattern. |
| `hostname` | The hostname it answers on, as written (`*` is every hostname), or `null` when it matches by pattern. |
| `pattern` | Its hostname pattern, as written, or `null` when it matches by hostname. |
| `routes` | Its routes, flattened, in the order the router tries them. |

A route:

| Field | Value |
| --- | --- |
| `name` | The route's name. A nested route's is `parent/child`. |
| `pattern` | The route's whole pattern, with its parents' in front. |
| `inboundMiddleware` | The names of the functions that run before a target's handlers, in the order they run. |
| `outboundMiddleware` | The names of the functions that run after them, in the order they run. |
| `errorHandlers` | The names of the route's error handlers, in the order they are tried. |
| `targets` | The route's targets. |

A target:

| Field | Value |
| --- | --- |
| `name` | The target's name. |
| `qualifiedName` | The name with the route's in front, as logs and errors show it. |
| `methods` | The HTTP methods it answers. A target declared with `*` lists every method. |
| `tags` | The target's tags. |
| `requestHandlers` | The names of its request handlers, in the order they run. |
| `errorHandlers` | The names of its own error handlers. |

Every name is a function's name, and `(anonymous)` stands for a function
without one. Name your handlers and middleware so this list is useful.

The real output is one line. Here it is for the same project, indented, and
with all but the first two routes and the last one left out:

```
$ kixx-dev routes --json 2>/dev/null
{
  "ok": true,
  "command": "routes",
  "data": {
    "virtualHosts": [
      {
        "name": "kixx-app",
        "hostname": "*",
        "pattern": null,
        "routes": [
          {
            "name": "fingerprinted-assets",
            "pattern": "/assets/:hash/*pathname",
            "inboundMiddleware": [],
            "outboundMiddleware": [],
            "errorHandlers": [],
            "targets": [
              {
                "name": "serve-asset",
                "qualifiedName": "fingerprinted-assets/serve-asset",
                "methods": [
                  "GET",
                  "HEAD"
                ],
                "tags": [],
                "requestHandlers": [
                  "staticAssetRequestHandler"
                ],
                "errorHandlers": []
              }
            ]
          },
          {
            "name": "publishing-api/discovery",
            "pattern": "/publishing-api/v1{/}",
            "inboundMiddleware": [
              "requireDeployKey"
            ],
            "outboundMiddleware": [],
            "errorHandlers": [],
            "targets": [
              {
                "name": "get",
                "qualifiedName": "publishing-api/discovery/get",
                "methods": [
                  "GET"
                ],
                "tags": [],
                "requestHandlers": [
                  "getDiscovery"
                ],
                "errorHandlers": []
              }
            ]
          },
          {
            "name": "catch-all",
            "pattern": "*",
            "inboundMiddleware": [],
            "outboundMiddleware": [],
            "errorHandlers": [],
            "targets": [
              {
                "name": "serve-content",
                "qualifiedName": "catch-all/serve-content",
                "methods": [
                  "GET",
                  "HEAD"
                ],
                "tags": [],
                "requestHandlers": [
                  "staticAssetRequestHandler",
                  "hyperviewPageHandler"
                ],
                "errorHandlers": []
              }
            ]
          }
        ]
      }
    ]
  }
}
```

New fields may be added to these objects. Fields are not removed or renamed.
