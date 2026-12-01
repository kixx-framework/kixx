create-kixx
===========

Create a [Kixx](https://www.kixx.dev) project with `npm create`:

```sh
npm create kixx@alpha my-site
```

That runs `kixx-dev new my-site`, from the `kixx-dev` package of the same version, with the same prompts, options, output, and exit codes. npm keeps flags for itself unless they follow `--`:

```sh
npm create kixx@alpha my-site -- --yes --targets node
```

It needs Node.js 24 or later, and `git` 2.28 or later with a commit identity. See [`kixx-dev new`](https://github.com/kixx-framework/kixx/blob/main/usage-docs/kixx-dev/new.md) for every option.

## After you create a project

The project's next step is `kixx-dev dev`, which needs the `kixx-dev` command. On success, `create-kixx` prints the exact command that installs the version it ran, for example:

```sh
npm install -g kixx-dev@7.0.0-alpha.1
```

`npm install -g kixx-dev@alpha` works too.

Copyright and License
---------------------
Copyright: (c) 2017 - 2026 by Kris Walker (www.kriswalker.me)

Licensed under the MIT license. See LICENSE for details.
