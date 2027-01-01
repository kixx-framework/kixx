Admin
=====

The admin plugin: the administrators of a Kixx site, what each may do, and the Admin Panel. It is being built. An administrator can sign up from an invite, sign in, and sign out, and a command line client can accept an invite. Nothing serves the panel itself, `/admin`, yet, and a sign-in needs it: it ends with a redirect there.

It depends on the doc-store plugin, and registers two services:

- `CsrfTokenSigner` - signs and verifies the anti-forgery token in every protected form. Core's CSRF helpers ask for it by name. See `kixx/forms/README.md`.
- `AdminRoles` - the roles, and what each one grants: `derivePermissions(roleIds)`, `isRoleId(id, category)`, and `listAttachableRoles(category)`.

It registers four collections. `AdminUser` and `AdminInvite` are in the document store; users have a unique index on the email address, and no migration is needed. `UserSession` and `RateLimit` are in the key/value store, and expire there.

Installing
----------

```
kixx-dev add admin
```

It copies the plugin, and doc-store when your project doesn't have it, into your project's `plugins/`, rewrites the generated files, and records both in `kixx.lock.json`. See `usage-docs/kixx-dev/add.md`.

A project made by 7.0.0-alpha.2 can't add this plugin yet: its core doesn't know the `permissions` manifest key, and refuses the manifest.

Signing In
----------

| Request | What it does |
| --- | --- |
| `GET`, `POST /login/admin/new` | The sign-in form |
| `GET`, `POST /users/admin/new?invite=<token>` | The sign-up form. It needs an invite that still works |
| `POST /logout/admin` | Ends the session |
| `POST /admin-api/v1/users/invite` | Accepts an invite over JSON:API, with the token as the bearer. See `usage-docs/kixx-app/admin-api.md` |

- To make the first administrator, set `ADMIN_BOOTSTRAP_TOKEN` and open `/users/admin/new?invite=<its value>`. It works once.
- An invite works once, for 72 hours, and can be revoked. A session lasts 3 days, in a cookie that scripts can't read and that is sent only over HTTPS when the site uses it.
- Every form is protected against cross-site request forgery. A sign-in or sign-up with a missing or expired token is a 403. A sign-out with one changes nothing and goes to the sign-in page, which has a fresh sign-out form.
- Failed sign-ins are counted by client address, and by address and email together. Failed sign-ups and invites that match nothing are counted by address. The accept-invite endpoint has no limit.
- The client address comes from Cloudflare, or from the connection on Node.js and Deno. Behind a proxy on Node.js or Deno, set `TRUST_PROXY`, or every client shares the proxy's address and its limits. The proxy must replace the `X-Forwarded-For` header, not add to it: the first address in it is the one that counts.

Content
-------

The plugin ships everything the panel renders with, and uses nothing from your project's theme, so you can change or replace the theme freely. Your project can't supply a file at a path the plugin uses:

| Path | What it is |
| --- | --- |
| `pages/admin/`, `pages/login/admin/`, `pages/users/admin/` | The panel, sign-in, and sign-up pages |
| `templates/base/admin.html`, `templates/base/admin-login.html` | The base templates of a panel page, and of the sign-in and sign-up pages |
| `templates/partials/admin/` | The head, header, navigation, and notice partials |
| `static-assets/admin-panel/` | The stylesheet bundle, `stylesheets/admin.css`, and the script, `javascript/admin.js` |

The panel remembers the light or dark color scheme under the same browser storage key as the 2027 Theme, so one choice covers both.

Secrets
-------

| Secret | Required | Meaning |
| --- | --- | --- |
| `CSRF_TOKEN_SIGNING_SECRET` | Outside development | Signs the anti-forgery token in every admin form. Use a long random value. Rotating it invalidates every open form. |
| `ADMIN_BOOTSTRAP_TOKEN` | No | Works once as an invite for the first administrator. |

In development an unset `CSRF_TOKEN_SIGNING_SECRET` falls back to a fixed value that is public, and the app logs a warning. Anywhere else the app doesn't boot without the secret.

Configuration
-------------

One config key, `ADMIN`. To change a setting, put it in an environment's section of `node-config.jsonc` or `cloudflare-config.jsonc`. The app checks every setting at startup, and a failure names its path. Each one is a positive whole number, and each number of seconds is at least 60.

| Setting | Default | Meaning |
| --- | --- | --- |
| `passwordHashing.iterations` | `50000` | The PBKDF2 iterations a new password hash uses. |
| `rateLimits.login` | `5`, `900`, `900` | Failed sign-ins. |
| `rateLimits.signup` | `10`, `900`, `900` | Failed sign-ups. |
| `rateLimits.invite` | `3`, `900`, `3600` | Invite tokens that match no invite. |

Each rate limit has three settings, in the order the table lists their defaults: `maxFailures`, how many failures lock a client out; `windowSeconds`, how long after the last failure the count is forgotten; and `cooldownSeconds`, how long a lockout lasts.

Roles and Permissions
---------------------

Four roles, most capable first: `root-admin`, `developer`, `admin`, and `editor`. They are defined in `lib/permissions/roles.js`.

What a role may do is a list of grants, and every installed manifest may add to it with the `permissions` key. This plugin's own grants are in its `plugin.json`. See "Permissions" in the plugin guide, `plugins/README.md`.

- A grant allows; nothing denies. A `*` stands for everything, and a value that ends in `:*` for everything under it: `urn:kixx:admin:jobs` and `urn:kixx:admin:jobs:*` are different resources.
- The app doesn't boot when a grant names a role that doesn't exist. The message names the manifest's owner.
- The `editor` role holds only publishing grants: reading and creating under `urn:kixx:publishing:`, updating `urn:kixx:publishing:builds`, and managing `urn:kixx:publishing:files`. A manifest that grants it anything else fails the boot.

Another plugin or the app imports three functions from `mod.js`, never from a file inside the plugin:

- `authorize(decisions, options)` - middleware that lets a request through only when the signed-in user is granted every decision. Attach it after the sign-in middleware, which sets `context.user`.
- `requirePermission(user, decision, options)` - throws a 403 when the user isn't granted the decision.
- `evaluatePermissions(permissions, decision)` - whether a list of grants allows a decision.
