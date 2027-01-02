import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import ApplicationContext from '../../../kixx/context/application-context.js';
import CsrfTokenSigner from '../../../kixx/forms/csrf-token-signer.js';
import { validatePluginManifest } from '../../../kixx/tooling/plugin-manifest.js';
import * as plugin from '../../../plugins/admin/plugin.js';
import { readAdminManifest } from './helpers/admin-manifest.js';


const CSRF_SECRET = 'a-secret-only-this-test-knows';

// A context as boot hands it to the plugin, and the warnings it logs.
function createContext(options) {
    const {
        environment = 'production',
        env = { CSRF_TOKEN_SIGNING_SECRET: CSRF_SECRET },
        adminConfig = {},
        contributedPermissions = [],
        contributedNavigation = [],
    } = options ?? {};

    const manifest = readAdminManifest();
    const warnings = [];

    const context = new ApplicationContext({
        config: {
            environment,
            env: { ADMIN: { ...manifest.config.defaults.all.ADMIN, ...adminConfig } },
        },
        env,
        runtime: {},
        logger: { warn: (...args) => warnings.push(args) },
        permissions: [
            ...manifest.permissions.map((entry) => ({ owner: 'admin', ...entry })),
            ...contributedPermissions,
        ],
        adminPanel: {
            navigation: [
                ...manifest.adminPanel.navigation.map((item) => ({ owner: 'admin', ...item })),
                ...contributedNavigation,
            ],
        },
    });

    const indexes = [];

    context.registerService('DocumentStore', { defineIndexes: (definitions) => indexes.push(...definitions) });
    context.registerService('KeyValueStore', {});

    return { context, warnings, indexes };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('admin plugin.js', ({ it }) => {
    it('has a valid manifest (PLUG-1)', () => {
        const manifest = readAdminManifest();

        validatePluginManifest(manifest, { file: 'plugins/admin/plugin.json' });

        assertEqual('admin', manifest.name);
        assertEqual('doc-store', manifest.dependencies.join());
    });

    it('registers its services, and logs nothing when the secret is set', () => {
        const { context, warnings } = createContext();

        plugin.register(context);
        plugin.initialize(context);

        assert(context.getService('CsrfTokenSigner') instanceof CsrfTokenSigner);
        assertEqual(3, context.getService('AdminRoles').listAttachableRoles('admin').length);

        for (const name of readAdminManifest().services) {
            assert(context.hasService(name), name);
        }

        assertEqual(0, warnings.length);
    });

    it('registers its four collections, and declares the email address index, in initialize()', () => {
        const { context, indexes } = createContext();

        plugin.initialize(context);

        for (const name of [ 'AdminUser', 'AdminInvite', 'UserSession', 'RateLimit' ]) {
            assertEqual(name, context.getCollection(name).type);
        }

        assertEqual(
            JSON.stringify([ { name: 'admin_user_email_address', jsonPath: '$.emailAddress', unique: true } ]),
            JSON.stringify(indexes),
        );
    });

    it('signs with the secret it is given, in development too', async () => {
        for (const environment of [ 'production', 'development' ]) {
            const { context, warnings } = createContext({ environment });

            plugin.register(context);

            const token = await context.getService('CsrfTokenSigner').sign('sid', 60);

            assertEqual(true, await new CsrfTokenSigner(CSRF_SECRET).verify(token, 'sid'));
            assertEqual(0, warnings.length);
        }
    });

    it('falls back to a development-only secret, with one warning (SEC-2)', async () => {
        for (const env of [ {}, { CSRF_TOKEN_SIGNING_SECRET: '' } ]) {
            const first = createContext({ environment: 'development', env });
            const second = createContext({ environment: 'development', env });

            plugin.register(first.context);
            plugin.register(second.context);

            const token = await first.context.getService('CsrfTokenSigner').sign('sid', 60);

            // The value is fixed, so an open form survives a restart.
            assertEqual(true, await first.context.getService('CsrfTokenSigner').verify(token, 'sid'));
            assertEqual(true, await second.context.getService('CsrfTokenSigner').verify(token, 'sid'));

            assertEqual(1, first.warnings.length);
            assertMatches('CSRF_TOKEN_SIGNING_SECRET', first.warnings[0][0]);
        }
    });

    it('fails the boot with no secret outside development, naming it (SEC-2)', () => {
        for (const environment of [ 'production', 'staging' ]) {
            for (const env of [ {}, { CSRF_TOKEN_SIGNING_SECRET: '' } ]) {
                const { context } = createContext({ environment, env });
                const error = catchError(() => plugin.register(context));

                assertEqual('OperationalError', error?.name);
                assertMatches('CSRF_TOKEN_SIGNING_SECRET', error.message);
            }
        }
    });

    it('refuses the development value outside development, and never prints it (SEC-2)', () => {
        const value = 'insecure-csrf-token-signing-secret-for-development-only';
        const { context } = createContext({ env: { CSRF_TOKEN_SIGNING_SECRET: value } });
        const error = catchError(() => plugin.register(context));

        assertEqual('OperationalError', error?.name);
        assertFalsy(error.message.includes(value));
    });

    it('fails the boot for an invalid setting, naming its path', () => {
        const { context } = createContext({ adminConfig: { passwordHashing: { iterations: 0 } } });

        assertMatches('ADMIN.passwordHashing.iterations', catchError(() => plugin.register(context))?.message);
    });

    it('merges grants the other manifests declare, and refuses an unknown role', () => {
        const grants = [ { action: 'list', resource: 'urn:visits:counts' } ];
        const { context } = createContext({ contributedPermissions: [ { owner: 'visits', role: 'developer', grants } ] });

        plugin.initialize(context);

        const derived = context.getService('AdminRoles').derivePermissions([ 'developer' ]);

        assertEqual(JSON.stringify(grants[0]), JSON.stringify(derived.at(-1)));

        const unknown = createContext({ contributedPermissions: [ { owner: 'visits', role: 'visitor', grants } ] });
        const error = catchError(() => plugin.initialize(unknown.context));

        assertMatches('visits', error?.message);
        assertMatches('visitor', error.message);
    });

    it('lists navigation the other manifests declare, and refuses an unknown group', () => {
        const item = { owner: 'visits', group: 'content', label: 'Visits', description: 'See the visits.', path: '/visits' };
        const { context } = createContext({ contributedNavigation: [ item ] });

        plugin.initialize(context);

        const { groups } = context.getService('AdminNavigation').forUser({ permissions: [] }, '/admin');
        assertEqual('Visits,Style Guide', groups.flatMap(({ items }) => items.map(({ label }) => label)).join());

        const unknown = createContext({ contributedNavigation: [ { ...item, group: 'contents' } ] });
        const error = catchError(() => plugin.initialize(unknown.context));

        assertEqual('AssertionError', error?.name);
        assertMatches('declared by visits names the group "contents"', error.message);
    });
});
