Adding a Page to the Admin Panel
================================

For the author of a plugin, or of an app, that adds a page to the Admin Panel at `/admin`. Your manifest names the page's route, its link, and who may open it. The panel supplies the sign-in check, the header, the navigation, the error pages, and the styles.

The example is a plugin named `visits` that adds one page, `/admin/visits`.

The Files
---------

```
plugins/visits/
├── plugin.json
├── panel-routes.js                     # The page's route
└── panel/                              # The page's content, compiled only with the admin plugin
    ├── pages/admin/visits/page.json
    ├── pages/admin/visits/page.html
    ├── pages/admin/visits/page.css
    └── static-assets/visits/panel.js   # The page's own script, when it needs one
```

The Manifest
------------

This is a whole `plugin.json`:

```json
{
    "name": "visits",
    "version": "1.0.0",
    "core": "7.0.0",
    "description": "Counts visits, and shows the counts in the Admin Panel.",
    "permissions": [
        {
            "role": "developer",
            "grants": [ { "action": "list", "resource": "urn:visits:counts" } ]
        }
    ],
    "adminPanel": {
        "routes": [
            { "module": "./panel-routes.js", "mount": "/visits", "name": "visits" }
        ],
        "navigation": [
            {
                "group": "content",
                "label": "Visits",
                "description": "See how many visits each page had.",
                "path": "/visits",
                "permission": { "action": "list", "resource": "urn:visits:counts" }
            }
        ]
    },
    "whenInstalled": {
        "admin": {
            "content": {
                "pagesDirectory": "./panel/pages",
                "staticAssetsDirectory": "./panel/static-assets"
            }
        }
    }
}
```

- **`adminPanel` and `permissions` are at the top level,** and the content is in `whenInstalled.admin`. So the plugin still works in a project without the admin plugin: the route isn't imported, the page isn't compiled, and the link and the grants are unused. You don't list `admin` in `dependencies`.
- **`mount` and `path` leave out `/admin`.** The page is at `/admin/visits`, and its route names start with `admin-panel/visits/`.
- **`permissions`** gives a role what the page asks for. The roles are `root-admin`, `developer`, `admin`, and `editor`. `root-admin` may do everything already. `editor` can't be given anything outside publishing. The app doesn't boot when a grant breaks either rule, or names another role. See "Roles and Permissions" in the plugin's `README.md`.
- **Choose resource names of your own,** such as `urn:visits:counts`. The `urn:kixx:` names belong to Kixx.

Run `kixx-dev generate` after you change the manifest. The full reference for both keys is `plugins/README.md`.

**An app** does the same with `permissions` and `adminPanel` in `app/app.json`. Its route module is in `app/` and imports from `../plugins/admin/mod.js` and `../kixx/`. Its content goes in the project's own directories: `pages/admin/visits/` and `static-assets/visits/`. An app that adds a page needs the admin plugin installed.

Navigation
----------

Each entry of `navigation` is a link in the panel's menu and a card on the dashboard. The card shows the `label` and the `description`, and its link reads "Open" and the label.

`group` is one of these four, shown in this order:

| `group` | Title | For |
| --- | --- | --- |
| `content` | Content | What the site publishes, and what it collects |
| `reference` | Reference | Something to read |
| `access` | Access | Who may sign in, and what they may do |
| `developers` | Developers | Operating the site |

- **The groups are fixed.** The app doesn't boot when an entry names another one. The message names the manifest's owner.
- **A link with a `permission` is shown only to a user who is granted it.** A link without one is shown to everyone who signs in.
- **The link is marked as the current page** on its own page and on every page under it. A page under `/visits`, such as `/visits/2027`, needs no link of its own.

The Route
---------

```js
// plugins/visits/panel-routes.js
import HyperviewPageHandler from '../../kixx/hyperview/hyperview-page-handler.js';
import { authorize } from '../admin/mod.js';


function getVisitCounts(_context, _request, response) {
    return response.updateProps({ counts: [ { page: '/about', total: 12 } ] });
}

export default [
    {
        pattern: '{.:suffix}{/}',
        name: 'counts',
        targets: [
            {
                name: 'list',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [
                    authorize([ { action: 'list', resource: 'urn:visits:counts' } ]),
                    getVisitCounts,
                    HyperviewPageHandler({ baseTemplateId: 'admin.html', usePageCache: false }),
                ],
            },
        ],
    },
];
```

- **The sign-in check is done for you.** The route is nested in the panel's, so it runs only for a signed-in user, who is `context.user`. An expected error it throws, such as `NotFoundError`, is shown as an error page in the panel.
- **`authorize` decides who gets in, and you must add it.** Put it first in `requestHandlers`, and give every target one: a form's `POST` needs its own. It answers 403 unless the user is granted every decision in its list. The link's `permission` hides a link and protects nothing, so use the same `action` and `resource` in both.
- **Keep `{.:suffix}{/}` in the pattern of a page,** as in `/year{.:suffix}{/}`. When a project turns JSON responses on, a page is also served at its path with `.json`. Without the suffix, that path misses your route and its `authorize`, and the panel's last route serves it.
- **`usePageCache: false` is required on every panel page.** The header holds the signed-in user's email address and a sign-out form with a token of its own.
- **Import only from the admin plugin's `mod.js`.** Any other file in it may move.

**A page published under `/admin/` with no route of its own is open to every signed-in user.** The panel's last route serves it, whatever their role. So:

- Put `authorize` on a route, for every page that isn't for everyone.
- Put nothing private in a template or a `page.json`. Read it in a request handler, behind `authorize`, and pass it with `response.updateProps()`.

**A form** uses core's `BaseForm` and its CSRF helpers; see `kixx/forms/README.md`. Every form that changes something needs the CSRF check.

The Page
--------

```json
{
    "template": "page.html",
    "subpage": {
        "title": "Visits"
    },
    "includes": {
        "page_stylesheet": { "filename": "page.css" }
    }
}
```

`subpage.title` is the page's name. The browser tab shows it followed by `| Admin`. Set no `page.title`, so that every page of the panel is titled the same way.

```html
<main class="admin-main">
    <article class="admin-content-section flow">
        <header class="admin-content-section__header">
            <h1>Visits</h1>
            <p>How many visits each page had.</p>
        </header>

        {{> admin/notice.html }}

        <div class="table-list" role="region" tabindex="0" aria-labelledby="visits-caption">
            <table class="table-list__table">
                <caption id="visits-caption" class="table-list__caption">Visits</caption>
                <thead>
                    <tr>
                        <th scope="col">Page</th>
                        <th scope="col">Visits</th>
                    </tr>
                </thead>
                <tbody>
                    {{#each counts as |count| }}
                    <tr>
                        <th scope="row">{{ count.page }}</th>
                        <td class="visits-total">{{ count.total }}</td>
                    </tr>
                    {{/each}}
                </tbody>
            </table>
        </div>

        <button class="button" type="button" data-js-behavior="visits-refresh">Refresh</button>
    </article>

    <script type="module" src="{{ assetUrl assets "/visits/panel.js" }}"></script>
</main>
```

- **Put everything in one `<main class="admin-main">`,** the script tag included. The base template lays out exactly two columns: the navigation, and the one element your template adds.
- **The base template is `admin.html`.** It has the document's head, the header, the navigation, the stylesheet, and the panel's script. Don't use `admin-login.html`, which is for the sign-in and sign-up pages.
- **One partial is made for your pages: `admin/notice.html`.** It shows a message above the page's content when a handler sets `notice` to `{ tone, role, title, message }`. `tone` is `info`, `success`, `warning`, or `error`, and `role` is the message's ARIA role, `status` or `alert`. It renders nothing when `notice` isn't set. The other partials in `admin/` are parts of the base templates.
- **The panel has already set `adminNav` and `adminAccount`** in the page's data, for the navigation and the header. Don't reuse the names.

Styles
------

The panel's stylesheet is on every page. **Copy markup from the style guide at `/admin/style-guide`** instead of writing new styles: it documents the layout classes, the type, and every component, with an example of each.

Your site's own stylesheet isn't loaded, and a plugin can't add a file to the panel's. For what is missing, name a CSS file as the `page_stylesheet` include, as above. It is written into the page's head:

```css
.visits-total {
    color: var(--color-ink-muted);
    text-align: end;
}
```

Use the panel's `--color-*` tokens and never a literal color, so the page works in the light and the dark color scheme.

Scripts
-------

The panel's own script gives every page two behaviors you may use: `data-js-behavior="copy-field"`, which the style guide documents, and the color scheme toggle in the header.

For a behavior of your own, load a script from the page's template, as the example does, with `assetUrl`. It runs only on that page. Put the file under a directory named for your plugin, because every plugin and the project share one set of asset paths.

```js
// plugins/visits/panel/static-assets/visits/panel.js
for (const button of document.querySelectorAll('[data-js-behavior="visits-refresh"]')) {
    button.addEventListener('click', () => location.reload());
}
```

Before You Ship
---------------

1. Sign in as each role. Check who sees the link, and open the page's address as a role that shouldn't: it must be a 403.
2. Check that the page's address, signed out, goes to the sign-in page.
3. Run `kixx-dev check`, which compiles the page with the project's content.
4. Narrow the window, and switch the color scheme.
5. Start the app without the admin plugin. It must boot.
