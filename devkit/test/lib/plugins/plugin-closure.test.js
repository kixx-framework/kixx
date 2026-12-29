import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import { checkPayloadPlugins, resolvePluginClosure } from '../../../lib/plugins/plugin-closure.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


function manifest(name, dependencies) {
    return JSON.stringify({ name, version: `1.0.0-${ name }`, ...(dependencies === undefined ? {} : { dependencies }) });
}

// A payload whose plugins are the given manifests, by name.
async function makePayload(plugins) {
    const files = { '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }' };

    for (const [ name, text ] of Object.entries(plugins)) {
        files[`/payload/plugins/${ name }/plugin.json`] = text;
    }

    return createDirectoryPayload({
        fileSystem: createMemoryFileSystem(files),
        roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' },
    });
}

async function resolveNames(plugins, names, isInstalled) {
    const closure = await resolvePluginClosure({ payload: await makePayload(plugins), names, isInstalled });

    return closure.map(({ name }) => name).join(',');
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// PLUG-3: `add` installs a plugin and its dependencies.
describe('plugins/plugin-closure resolvePluginClosure()', ({ it }) => {

    const PLUGINS = Object.freeze({
        admin: manifest('admin', [ 'object-store', 'doc-store' ]),
        'doc-store': manifest('doc-store'),
        'job-queue': manifest('job-queue', [ 'doc-store' ]),
        'object-store': manifest('object-store', [ 'doc-store' ]),
        studio: manifest('studio', [ 'admin' ]),
    });

    it('returns a plugin with no dependencies alone, with its version and dependencies', async () => {
        const closure = await resolvePluginClosure({ payload: await makePayload(PLUGINS), names: [ 'doc-store' ] });

        assertEqual(
            JSON.stringify([ { name: 'doc-store', version: '1.0.0-doc-store', dependencies: [] } ]),
            JSON.stringify(closure),
        );
    });

    it('puts a dependency before its dependent (PLUG-3)', async () => {
        assertEqual('doc-store,job-queue', await resolveNames(PLUGINS, [ 'job-queue' ]));
    });

    it('follows dependencies of dependencies, and lists each plugin once', async () => {
        assertEqual('doc-store,object-store,admin,studio', await resolveNames(PLUGINS, [ 'studio' ]));
    });

    // The order the project's resolver gives the same plugins.
    it('takes the plugin first by name whose dependencies are all placed', async () => {
        const forward = await resolveNames(PLUGINS, [ 'doc-store', 'object-store', 'job-queue', 'admin' ]);
        const backward = await resolveNames(PLUGINS, [ 'admin', 'job-queue', 'object-store', 'doc-store' ]);

        assertEqual('doc-store,job-queue,object-store,admin', forward);
        assertEqual(forward, backward);
    });

    it('lists a plugin asked for twice, or asked for and depended on, once', async () => {
        assertEqual('doc-store,job-queue', await resolveNames(PLUGINS, [ 'job-queue', 'doc-store', 'job-queue' ]));
    });

    it('returns nothing for no names', async () => {
        assertEqual('', await resolveNames(PLUGINS, []));
    });

    it('refuses a name the payload lacks, listing the plugins it carries', async () => {
        const error = await catchAsyncError(() => resolveNames(PLUGINS, [ 'blog' ]));

        assertEqual('UsageError', error?.name);
        assertMatches('no plugin named "blog"', error.message);
        assertMatches('It carries: admin, doc-store, job-queue, object-store, studio.', error.message);
    });

    it('refuses a name when the payload carries no plugins', async () => {
        const error = await catchAsyncError(() => resolveNames({}, [ 'doc-store' ]));

        assertEqual('UsageError', error?.name);
        assertMatches('It carries no plugins.', error.message);
    });

    // A name becomes a path only after it matched the payload's list.
    it('refuses a name that is a path, without reading it', async () => {
        const error = await catchAsyncError(() => resolveNames(PLUGINS, [ '../kixx' ]));

        assertEqual('UsageError', error?.name);
        assertMatches('no plugin named "../kixx"', error.message);
    });

    it('refuses a dependency that is in neither the payload nor the project, naming both plugins', async () => {
        const plugins = { reports: manifest('reports', [ 'charts' ]) };
        const error = await catchAsyncError(() => resolveNames(plugins, [ 'reports' ]));

        assertEqual('UsageError', error?.name);
        assertMatches('The "reports" plugin depends on "charts"', error.message);
    });

    it('leaves out a dependency the project has and the payload lacks', async () => {
        const plugins = { reports: manifest('reports', [ 'charts', 'doc-store' ]), 'doc-store': manifest('doc-store') };
        const asked = [];

        const names = await resolveNames(plugins, [ 'reports' ], (name) => {
            asked.push(name);
            return name === 'charts';
        });

        assertEqual('doc-store,reports', names);
        // The project is asked only about what the payload lacks.
        assertEqual('charts', asked.join(','));
    });

    it('ends on a cycle, and leaves the project\'s resolver to report it', async () => {
        const plugins = {
            alpha: manifest('alpha', [ 'beta' ]),
            beta: manifest('beta', [ 'gamma' ]),
            gamma: manifest('gamma', [ 'alpha' ]),
            self: manifest('self', [ 'self' ]),
        };

        assertEqual('alpha,gamma,beta', await resolveNames(plugins, [ 'alpha' ]));
        assertEqual('self', await resolveNames(plugins, [ 'self' ]));
    });

    it('counts dependencies that are not a list of names as none', async () => {
        const plugins = {
            text: manifest('text', 'doc-store'),
            object: manifest('object', { 'doc-store': '1.0.0' }),
            mixed: manifest('mixed', [ 7, null, '', 'doc-store' ]),
            'doc-store': manifest('doc-store'),
        };

        assertEqual('text', await resolveNames(plugins, [ 'text' ]));
        assertEqual('object', await resolveNames(plugins, [ 'object' ]));
        assertEqual('doc-store,mixed', await resolveNames(plugins, [ 'mixed' ]));
    });

    it('throws for a manifest that is not JSON, naming it', async () => {
        const error = await catchAsyncError(() => resolveNames({ broken: '{ "name": ' }, [ 'broken' ]));

        assertEqual('Error', error?.name);
        assertMatches('plugins/broken/plugin.json is not valid JSON', error.message);
    });

    // The first check of an install, made before the project is read.
    it('checkPayloadPlugins() resolves the plugins the payload carries when it carries each name', async () => {
        const available = await checkPayloadPlugins({ payload: await makePayload(PLUGINS), names: [ 'studio', 'doc-store' ] });

        assertEqual('admin,doc-store,job-queue,object-store,studio', available.join(','));
    });

    it('checkPayloadPlugins() refuses a name the payload lacks as resolvePluginClosure() does, and reads no manifest', async () => {
        const payload = await makePayload({ ...PLUGINS, broken: '{ "name": ' });
        const error = await catchAsyncError(() => checkPayloadPlugins({ payload, names: [ 'doc-store', 'blog' ] }));
        const closureError = await catchAsyncError(() => resolvePluginClosure({ payload, names: [ 'doc-store', 'blog' ] }));

        assertEqual('UsageError', error?.name);
        assertEqual('This kixx-dev has no plugin named "blog". It carries: admin, broken, doc-store, job-queue, object-store, studio.', error.message);
        assertEqual(error.message, closureError.message);

        // A manifest that is not JSON is no obstacle: none is read.
        assertEqual(6, (await checkPayloadPlugins({ payload, names: [ 'broken' ] })).length);
    });
});
