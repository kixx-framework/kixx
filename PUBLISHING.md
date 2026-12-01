Publishing Kixx
===============

How a Kixx release reaches npm and JSR. Only the maintainer publishes, tags, or configures a registry. Agents never push a `v*` tag: a tag push publishes.

Platform facts below were checked on 2026-11-30. Re-check the registry docs when a step behaves differently.

Distribution
------------

| Registry | Name | What it is | Install or run | Runtime |
|---|---|---|---|---|
| npm | `kixx-dev` | The CLI, with its payload | `npm install -g kixx-dev@alpha` | Node.js 24+ |
| JSR | `@kixx/dev` | The same CLI and payload | `deno install -g -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@7.0.0-alpha.0` | Deno 2.8+ |
| npm | `create-kixx` | A one-file wrapper that runs `kixx-dev new` | `npm create kixx@alpha my-site` | Node.js 24+ |

One version covers core, plugins, themes, the CLI, and the wrapper (D32). Its source is `kixx/plugin.json`. `kixx-dev` carries the payload (core, plugins, and themes) for its own version; it is staged into `devkit/payload/` at release time and never committed. `create-kixx` depends on exactly the same `kixx-dev` version.

The JSR examples use the exact version: while only prereleases exist, a bare `jsr:@kixx/dev` resolves only on Deno 2.9.6 or later. From 7.0.0 on, the bare form works.

The version
-----------

Set it only with the tool, from the repository root:

```
node tools/set-version.js 7.0.0-alpha.1
```

It writes `kixx/plugin.json`, `devkit/package.json`, `devkit/deno.json`, `create-kixx/package.json` (its version and its `kixx-dev` dependency), each plugin's `plugin.json`, the integration probe's `plugin.json`, and every exact `jsr:@kixx/dev@<version>` specifier in the install docs, keeping each file's formatting. `test/versions.test.js` fails when any copy differs.

Prereleases are `7.0.0-<id>.<n>`, for example `7.0.0-alpha.1`, and publish to npm under the dist-tag `<id>` (`alpha`). The first prerelease identifier must be a lowercase word. Stable versions are refused until S55 ships 7.0.0.

The release workflow
--------------------

`.github/workflows/release.yml` runs when a `v*` tag is pushed, and at no other time.

- **`Verify the release`:** `node tools/check-release-version.js "$GITHUB_REF_NAME"` checks the tag is `v` plus the version, refuses a stable version, and derives the dist-tag. The tag's commit must be on `main`. Then lint, and both unit suites on Node.js and Deno.
- **`Publish`:** stages the payload and checks the packed contents (`tools/check-package-contents.js`). Then it publishes `@kixx/dev` to JSR, `kixx-dev` to npm, and `create-kixx` to npm, in that order. `create-kixx` needs its exact `kixx-dev` on the registry first. JSR goes first because it has no dist-tags and is the least likely to need a setting fixed by hand.

Both registries authenticate with GitHub OIDC (trusted publishing). No token or secret is stored, and only the publish job gets `id-token: write`. Provenance is added automatically.

Each publish step skips a registry that already has the version, so re-running the workflow completes a partial release.

Actions are pinned to commit SHAs. Update them in `ci.yml` and `release.yml` together.

Publishing a release
--------------------

1. On a branch: `node tools/set-version.js <version>`.
2. Run the suites: `node run-tests.js`, `deno run -A run-tests.js`, `node devkit/run-tests.js`, `deno run -A devkit/run-tests.js`, `node run-linter.js`, `node devkit/run-linter.js devkit`.
3. Open a pull request, wait for CI (including `Package and scaffold from the packed artifacts`), and merge it to `main` with a merge commit.
4. Tag the merge commit and push only the tag:

   ```
   git tag v<version> <merge commit>
   git push origin v<version>
   ```

5. Watch the `Release` run in GitHub Actions.
6. Verify:

   ```
   npm view kixx-dev@<version>
   npm view create-kixx@<version>
   npm dist-tag ls kixx-dev
   curl -s https://jsr.io/@kixx/dev/meta.json | jq '.versions | keys'
   ```

   Then try each install in a scratch location:

   ```
   npm install -g --prefix /tmp/kixx-npm kixx-dev@<id>
   /tmp/kixx-npm/bin/kixx-dev --version
   deno install -g --root /tmp/kixx-deno -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@<version>
   npm create kixx@<id> /tmp/kixx-site -- --yes
   ```

Options for `npm create` go after `--`.

Failure handling
----------------

- **A failure before any publish step** (the tag check, the on-main check, lint, tests, or the package check): nothing was published. Fix it on `main`, then move the tag to the fixed commit: `git tag -f v<version> <commit>` and `git push -f origin v<version>`. Only the maintainer moves a tag.
- **A failure in a publish step:** fix the registry setting (trust, package link, access), then re-run the failed jobs. Registries that already have the version are skipped.
- **A partial release** (JSR published, npm failed): re-run. JSR is skipped.
- **A wrong release that a registry already has:** never move the tag. Fix it and release the next prerelease.
- **`You must specify a tag using --tag when publishing a prerelease version`:** npm 11 refuses a prerelease without `--tag`. The workflow always passes `--tag "$DIST_TAG"`; a manual publish must pass `--tag alpha` (or the prerelease's id).

Registry setup, done once
-------------------------

npm trusted publishing needs the package to exist, and a CI publish to JSR needs the package created and linked first. So the first release is bootstrapped by hand:

1. **npm, by hand.** On a clean checkout of the merge commit, logged in to npm:

   ```
   node tools/check-release-version.js v7.0.0-alpha.0
   node tools/stage-devkit-payload.js
   npm publish ./devkit --tag alpha --access public
   npm publish ./create-kixx --tag alpha --access public
   rm -rf devkit/payload
   ```

   Always use a `./` path: `npm publish devkit` names a registry package. `kixx-dev` must be first. Then check `npm dist-tag ls kixx-dev` and `npm dist-tag ls create-kixx`: the registry may also set `latest` on a package's first publish. Decide whether to keep it; a bare `npm create kixx` would then get the prerelease.
2. **JSR package.** On jsr.io, create the scope `@kixx` and the package `@kixx/dev`, and in its settings link the GitHub repository `kixx-framework/kixx`.
3. **First JSR publish, through the workflow.** Push the tag `v7.0.0-alpha.0` on the merge commit. The workflow publishes to JSR and skips both npm steps. If the JSR step fails for a reason the settings can't fix, publish from a clean checkout of the tag by hand: `node tools/stage-devkit-payload.js`, then `deno publish --config devkit/deno.json` (browser authentication).
4. **npm trust, for `kixx-dev` and `create-kixx`.** GitHub Actions, organization `kixx-framework`, repository `kixx`, workflow `release.yml`, no environment, with direct publishing allowed (`--allow-publish`). A config created after 2026-05-20 otherwise allows only staged publishing. A new config must succeed within 2 days, so create or confirm it shortly before the first workflow npm publish. Trusted publishing needs npm 11.5.1 or later; the workflow upgrades npm when it is older.
5. **`repository.url`** in both `package.json` files must match `https://github.com/kixx-framework/kixx.git` exactly, case included. `repository.directory` names the package's directory.
6. **After the first workflow npm publish,** set each npm package's publishing access to "Require two-factor authentication and disallow tokens".
