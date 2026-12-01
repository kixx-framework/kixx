# create-kixx

Creates a [Kixx](https://www.kixx.dev) project. `npm create kixx` runs this package, which runs `kixx-dev new` from the [kixx-dev](https://www.npmjs.com/package/kixx-dev) package at the same version.

```
npm create kixx@alpha my-site
```

Options for `kixx-dev new` go after `--`, so npm passes them through:

```
npm create kixx@alpha my-site -- --yes
```

Every option, prompt, and exit code is `kixx-dev new`'s own. See [the `kixx-dev new` docs](https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/new.md).

## Prerequisites

- Node.js 24 or later
- git 2.28 or later, with a user name and email configured

## On Deno

This package is for npm. On Deno, run `kixx-dev new` from JSR instead. Kixx 7 is in prerelease, so name the exact version, which matches this package's:

```
deno run -A jsr:@kixx/dev@7.0.0-alpha.0 new my-site
```

See [the kixx-dev README](https://github.com/kixx-framework/kixx/blob/main/devkit/README.md).

## License

MIT. See [LICENSE](LICENSE).
