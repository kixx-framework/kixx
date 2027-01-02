The 2027 Theme
==============

The starter theme for new Kixx projects (THM-1, D46). It is the v6 default look: a CSS Zen Garden home page, a light and a dark color scheme with a toggle, and a small design system of tokens, layout primitives, and components.

`kixx-dev new` offers it as the only theme. Projects built in this repository (`tools/build-project.js`, the test app, and the devkit's conformance projects) use it too, so the tests see what `new` writes.

Layout
------

A theme holds content directories exactly as a project root holds them:

```
themes/2027/
├── pages/            # The home page: page.json, page.html, body.html, page.css
├── templates/
│   ├── base/         # default.html, the base template every page renders in
│   └── partials/     # Site meta, SEO meta, site header, site footer
├── static-assets/
│   ├── stylesheets/  # stylesheet.css, which imports lib/*.css
│   └── javascript/   # site.js: the theme toggle and the copy field
├── public/           # Favicons, site.webmanifest, robots.txt
└── README.md         # This file. It is not copied into projects.
```

The Copy Rule
-------------

A builder copies only `pages/`, `templates/`, `static-assets/`, and `public/` from a theme, each to the same path at the project root, when the theme has it. Nothing else in a theme is copied.

Projects Own the Copy
---------------------

A project's copy of the theme is the project's own content (THM-2, D31). Edit it, or let Studio edit it. Themes are not upgraded, so a later Kixx version never changes a project's templates, styles, or pages. That is also why the lockfile does not list theme files.

The theme's JavaScript runs in the browser. A project's `eslint.config.js` lints `pages/`, `static-assets/`, and `templates/` with browser globals, and skips `public/`.

Known Issues for S33
--------------------

S33 in the planning repository's ROADMAP finishes the theme, and owns the theme requirements THM-1 to THM-3 (THM-3 is the design-system docs). Until then:

- **Hard-coded "Kixx" text.** The site header title (`Kixx`), `apple-mobile-web-app-title` (`Kixx`), the `site.webmanifest` names (`KixxSite`), and the footer's license line are fixed text, copied byte for byte from v6. They should come from the project's data.
- **Admin-looking selectors.** `static-assets/stylesheets/lib/components.css` holds `.table-list*` and `.status-badge*`, which only the v6 Admin Panel used. They are left in place. The Admin Panel is self-contained (R7) and never imports theme assets, so S33 decides whether a public site needs them.
- **Admin mentions in comments.** Comments in `design-tokens.css`, `typography.css`, and `layout.css` refer to admin screens and `admin-shell.css`, which are the admin plugin's. The plugin has a copy of these files of its own.
- **The home page is a placeholder.** It is an interpretation of the CSS Zen Garden, as in v6.
