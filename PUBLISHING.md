Publishing
==========

> **Only the operator releases.** Agents never publish and never push tags.
> No agent runs `npm publish`, `npm dist-tag`, `npm trust`, `npm login`, or a
> `deno publish` without `--dry-run`. `npm pack` and
> `deno publish --dry-run` are fine.

How Kixx is distributed, how to set up the registries once, and how to
publish, verify, and recover a release.

Distribution
------------

Three packages are published from this repository, all at the one Kixx
version:

| Registry | Package | Installs | Runtime |
|---|---|---|---|
| npm | `kixx-dev` | The `kixx-dev` command (`npm install -g kixx-dev@alpha`) | Node.js 24+ |
| JSR | `@kixx/dev` | The `kixx-dev` command (`deno install -g -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev@^7.0.0-alpha`) | Deno 2.8+ |
| npm | `create-kixx` | Nothing; `npm create kixx@alpha my-site` runs `kixx-dev new my-site` | Node.js 24+ |

- **One version.** Core, plugins, and the CLI share one version. Its source is
  `kixx/plugin.json`, and `node tools/set-version.js <version>` writes it into
  every manifest that holds it. `devkit/test/conformance/versions.test.js`
  fails on drift.
- **create-kixx's pin.** `create-kixx` depends on `kixx-dev` at exactly its
  own version, so `npm create` installs both in one step. It is the one
  recorded exception to "no runtime dependencies"; `kixx-dev` has none.
- **Dist-tags.** npm publishes under the tag the version names: the first
  prerelease identifier (`alpha` for `7.0.0-alpha.1`), else `latest`. A
  prerelease whose first identifier isn't lowercase letters only
  (`7.0.0-1`, `7.0.0-alpha1`, `7.0.0-Beta.1`), or is `latest` or `x`, is
  refused. Until 7.0.0 ships, every release is a
  prerelease and every doc uses `@alpha`; nobody moves `latest`, by hand or in
  the workflow, before then. JSR has no dist-tags: a prerelease is simply a
  version, and `jsr:@kixx/dev@^7.0.0-alpha` resolves the highest one.

The Release Workflow
--------------------

`.github/workflows/release.yml` runs only when a tag matching
`v[0-9]+.[0-9]+.[0-9]+` or `v[0-9]+.[0-9]+.[0-9]+-*` is pushed (not
`v6-final`, and never a branch). Its jobs, in order:

1. **Check the tag** (`check-tag`): `node tools/check-release.js <tag>` checks
   the tag is `v` plus the version every manifest holds and derives the
   dist-tag; then the tagged commit must be on `main`.
2. **CI** (`ci`): the whole of `ci.yml`, called with `uses:`. A release passes
   exactly what `main` passes, so a new CI job joins the gate.
3. **Publish** (`publish`): waits for the operator's approval in the `release`
   environment. It stages the payload and re-runs the JSR contents check, so
   the bytes published are the bytes checked, ensures npm 11.5.1 or later, and
   then publishes in this order: `@kixx/dev` to JSR, `kixx-dev` to npm, and
   `create-kixx` to npm (after `kixx-dev`, which it depends on), each npm
   package with `--tag <dist-tag>`. Between the JSR publish and the npm ones
   it runs `node tools/check-published-payload.js <version>`, which fails
   when JSR serves a payload file changed or not at all. JSR rewrites
   published JavaScript, and only the published version shows it (issue
   #194). If it fails, npm has nothing of this version: fix the cause and
   release the next version.

Both registries authenticate with GitHub OIDC (`id-token: write`, granted to
`publish` only); no token is stored. Each publish step skips a version its
registry already has, so re-running a workflow that failed partway finishes
the release. Actions are pinned to commit SHAs; update them deliberately.

Registry Setup (once)
---------------------

Neither registry lets automation create a package, so the first version is
published by hand, then trust is set up for the workflow. Do this from a clean
checkout of merged `main` at `7.0.0-alpha.0`, from the repository root.

1. **Stage and check:**

   ```
   npm install
   node run-tests.js && node devkit/run-tests.js
   node tools/stage-devkit-payload.js
   mkdir -p tmp
   NO_COLOR=1 deno publish --dry-run --allow-dirty --config devkit/deno.json 2> tmp/kixx-dev-jsr.txt
   node tools/check-package-contents.js tmp/kixx-dev-jsr.txt
   npm pack ./devkit --dry-run
   npm pack ./create-kixx --dry-run
   ```

   Always write `./devkit` and `./create-kixx`: a bare name means a package on
   the registry.

2. **Hand-publish to npm**, `kixx-dev` first, because `create-kixx` depends on
   it. This claims both names.

   ```
   npm login
   npm publish ./devkit --tag alpha --access public
   npm publish ./create-kixx --tag alpha --access public
   ```

3. **Record the dist-tags:** `npm view kixx-dev dist-tags` and
   `npm view create-kixx dist-tags`. Whether npm also set `latest` on a new
   package's first `--tag alpha` publish is undocumented. Write what happened
   here, under "Bootstrap record", and leave it as it is: 7.0.0 points `latest`
   at itself.

4. **JSR:** create `@kixx/dev` at https://jsr.io/new in the `@kixx` scope, and
   link the GitHub repository `kixx-framework/kixx` in its settings. Don't
   publish by hand: its first version comes from the workflow.

5. **GitHub:** in `kixx-framework/kixx`, create the environment `release`
   with yourself as required reviewer and its deployment tags limited to
   `v*`. Optionally add a tag ruleset protecting `v*`.

6. **npm trusted publishers:** on each of `kixx-dev` and `create-kixx`, add a
   trusted publisher: GitHub Actions, organization `kixx-framework`,
   repository `kixx`, workflow filename `release.yml`, environment `release`
   (on npmjs.com, or with `npm trust`). Do it no more than two days before the
   first workflow release: a configuration that hasn't published within two
   days expires.

7. **After the first workflow release** has published both npm packages, set
   each one's Publishing access to "Require two-factor authentication and
   disallow tokens".

The trusted publisher and JSR link of the old `kixx-devkit` / `@kixx/devkit`
point at `kixx-framework/kixx-devkit` and are unrelated.

### Bootstrap record

2026-12-02. Both names already held a `0.0.0-stage` placeholder under
`latest`. The `--tag alpha` publish of `7.0.0-alpha.0` moved `latest` to it
anyway:

```
$ npm view kixx-dev dist-tags
{ latest: '7.0.0-alpha.0', alpha: '7.0.0-alpha.0' }
$ npm view create-kixx dist-tags
{ latest: '7.0.0-alpha.0', alpha: '7.0.0-alpha.0' }
```

Releases through the workflow publish with `--tag alpha` only, so `latest`
stays on `7.0.0-alpha.0` until 7.0.0.

Publishing a Release
--------------------

1. **Choose the version:** `7.0.0-alpha.N` until 7.0.0.
2. **Set it** on a branch, from the repository root:

   ```
   node tools/set-version.js <version>
   node run-tests.js && deno run -A run-tests.js
   node devkit/run-tests.js && deno run -A devkit/run-tests.js
   ```

   Commit, open a pull request, and merge it with a merge commit.
3. **Tag the merge commit on `main`** and push only the tag:

   ```
   git tag v<version> <commit>
   git push origin v<version>
   ```

4. **Watch the Release run** in the Actions tab. When `Check the tag` and
   `CI` pass, approve the `Publish` job in the `release` environment.

Verify
------

```
npm view kixx-dev@<version> version
npm view create-kixx@<version> version
npm view kixx-dev dist-tags
npm view create-kixx dist-tags
curl -s https://jsr.io/@kixx/dev/meta.json
```

The `alpha` dist-tag names the version, and JSR's `versions` holds it. From a
checkout of the tag, check the payload JSR serves (the workflow already did):

```
node tools/check-published-payload.js <version>
```

Then, in a scratch directory:

```
npm create kixx@alpha my-site -- --yes
deno run -A --reload --min-dep-age=0 jsr:@kixx/dev@<version> new my-site-deno --yes
```

Deno may refuse a version published too recently (its minimum dependency
age); `--min-dep-age=0` turns that off for a check right after a release.

The npm run ends with `npm install -g kixx-dev@<version>`. The Deno run is the
JSR payload reader's real test: it fetches and verifies every payload file
over https. Inside one of the projects, check the installed Deno permissions
are enough:

```
deno run -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev generate
```

Install both into a temporary prefix, not your global one, and check
`kixx-dev --version`:

```
npm install -g --prefix /tmp/kixx-npm kixx-dev@alpha
/tmp/kixx-npm/bin/kixx-dev --version

deno install -g --root /tmp/kixx-deno -n kixx-dev -RWNE --allow-sys=homedir --allow-run jsr:@kixx/dev
/tmp/kixx-deno/bin/kixx-dev --version
```

Each npm package page shows a provenance statement.

Recovery
--------

- **Before any registry has the version** (the tag check, CI, or the publish
  job's own checks failed): fix it on `main`, then move the tag to the fixed
  commit (`git tag -f v<version> <commit>`,
  `git push -f origin v<version>`).
- **A registry or trust failure in a publish step:** fix the cause (the JSR
  repository link, an npm trusted publisher, the environment name), then
  "Re-run failed jobs". Published steps skip.
- **After any registry has the version:** never move the tag. Registry
  versions are permanent (don't rely on npm's unpublish rules). If the release
  itself is wrong, fix it on `main` and release the next prerelease
  (`7.0.0-alpha.N+1`).

Version Bumps Beyond Prereleases
--------------------------------

`set-version` never changes `OLDEST_SUPPORTED_PROJECT_VERSION`
(`devkit/lib/project/project-version.js`), which
`devkit/test/conformance/project-tooling.test.js` ties to core's version. When
MAJOR.MINOR.PATCH changes, `set-version` prints a note: decide that constant
by hand.
