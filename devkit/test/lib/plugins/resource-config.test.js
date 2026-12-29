import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { readCloudflareEnvironment } from '../../../lib/cloudflare/cloudflare-environment.js';
import { listPluginResources, planResourceConfig } from '../../../lib/plugins/resource-config.js';
import { parseJsonc, parseSecretsManifest } from '../../helpers/fake-parsers.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const FILEPATH = '/projects/my-site/cloudflare-config.jsonc';

// A new project's file, with a second environment.
const CONFIG = [
    '{',
    '    "name": "my-site",',
    '    // Only what has no default: the names and ids of this app\'s own',
    '    // Cloudflare resources.',
    '    "environments": {',
    '        "production": {',
    '            "WORKER": { "name": "my-site" },',
    '            "KEY_VALUE_STORE": {',
    '                "namespaceName": "my-site-key-value-store",',
    '                "namespaceId": "replace-with-key-value-namespace-id"',
    '            }',
    '        },',
    '        // The staging site.',
    '        "staging": {',
    '            "WORKER": { "name": "my-site-staging" }',
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const DOCUMENT_STORE = Object.freeze({ type: 'd1', owner: 'doc-store', config: 'DOCUMENT_STORE' });
const NOTES_NAMESPACE = Object.freeze({ type: 'kv', owner: 'notes', config: 'NOTES.kvNamespace' });

function plan(args) {
    return planResourceConfig({ text: CONFIG, filepath: FILEPATH, parseJsonc, resources: [ DOCUMENT_STORE ], ...args });
}

function catchRefusal(args) {
    try {
        plan(args);
    } catch (error) {
        return error;
    }
    return null;
}

function withProduction(members) {
    return CONFIG.replace(
        '            "WORKER": { "name": "my-site" },\n',
        `            "WORKER": { "name": "my-site" },\n${ members.map((line) => `            ${ line }\n`).join('') }`,
    );
}

function describeChanges(changes) {
    return changes.map(({ environment, path, value }) => `${ environment } ${ path } ${ value }`).join('\n');
}


// PLUG-3: a plugin's config is written, and only the values with no default.
describe('plugins/resource-config planResourceConfig()', ({ describe, it }) => {

    describe('a D1 database at DOCUMENT_STORE', ({ before, it }) => {
        let result;

        before(() => {
            result = plan({ environments: [ 'production' ] });
        });

        it('adds exactly the block with the database\'s name to the environment (PLUG-3)', () => {
            const expected = parseJsonc(CONFIG);

            expected.environments.production.DOCUMENT_STORE = { databaseName: 'my-site-document-store' };

            assertEqual(JSON.stringify(expected), JSON.stringify(parseJsonc(result.text)));
        });

        it('writes neither a binding name nor an id', () => {
            assertEqual(
                'databaseName',
                Object.keys(parseJsonc(result.text).environments.production.DOCUMENT_STORE).join(','),
            );
        });

        it('reports the member it added', () => {
            assertEqual('production DOCUMENT_STORE.databaseName my-site-document-store', describeChanges(result.changes));
            assertEqual(0, result.warnings.length);
        });

        it('keeps every comment and every other byte, and gives the block lines of its own', () => {
            assertEqual(
                CONFIG.replace(
                    '                "namespaceId": "replace-with-key-value-namespace-id"\n            }\n',
                    '                "namespaceId": "replace-with-key-value-namespace-id"\n            },\n'
                    + '            "DOCUMENT_STORE": {\n'
                    + '                "databaseName": "my-site-document-store"\n'
                    + '            }\n',
                ),
                result.text,
            );
        });

        it('changes nothing when run on its own output', () => {
            const again = plan({ text: result.text, environments: [ 'production' ] });

            assertEqual(result.text, again.text);
            assertEqual(0, again.changes.length);
        });
    });

    it('covers every environment of the file by default, each named after its own Worker', () => {
        const { text, changes } = plan();
        const { environments } = parseJsonc(text);

        assertEqual('my-site-document-store', environments.production.DOCUMENT_STORE.databaseName);
        assertEqual('my-site-staging-document-store', environments.staging.DOCUMENT_STORE.databaseName);
        assertEqual(
            'production DOCUMENT_STORE.databaseName my-site-document-store\n'
            + 'staging DOCUMENT_STORE.databaseName my-site-staging-document-store',
            describeChanges(changes),
        );
    });

    it('creates the missing parents of a KV namespace at a nested path, and adds namespaceName only', () => {
        const { text, changes } = plan({ resources: [ NOTES_NAMESPACE ], environments: [ 'staging' ] });
        const expected = parseJsonc(CONFIG);

        expected.environments.staging.NOTES = { kvNamespace: { namespaceName: 'my-site-staging-notes-kv-namespace' } };

        assertEqual(JSON.stringify(expected), JSON.stringify(parseJsonc(text)));
        assertEqual('staging NOTES.kvNamespace.namespaceName my-site-staging-notes-kv-namespace', describeChanges(changes));
        assertMatches(
            '            "NOTES": {\n'
            + '                "kvNamespace": {\n'
            + '                    "namespaceName": "my-site-staging-notes-kv-namespace"\n'
            + '                }\n'
            + '            }\n',
            text,
        );
    });

    it('adds two resources that share a parent the block lacks', () => {
        const resources = [ NOTES_NAMESPACE, { type: 'd1', owner: 'notes', config: 'NOTES.database' } ];
        const { text, changes } = plan({ resources, environments: [ 'production' ] });

        assertEqual(
            JSON.stringify({
                kvNamespace: { namespaceName: 'my-site-notes-kv-namespace' },
                database: { databaseName: 'my-site-notes-database' },
            }),
            JSON.stringify(parseJsonc(text).environments.production.NOTES),
        );
        assertEqual(2, changes.length);
    });

    it('leaves an existing name alone, whatever it is', () => {
        const text = withProduction([ '"DOCUMENT_STORE": { "databaseName": "the-team-database", "databaseId": "uuid-1" },' ]);
        const result = plan({ text, environments: [ 'production' ] });

        assertEqual(text, result.text);
        assertEqual(0, result.changes.length);
    });

    it('leaves a placeholder name alone: it is the developer\'s to replace', () => {
        const text = withProduction([ '"DOCUMENT_STORE": { "databaseName": "replace-with-document-store-name" },' ]);
        const result = plan({ text, environments: [ 'production' ] });

        assertEqual(text, result.text);
        assertEqual(0, result.changes.length);
        assertEqual(0, result.warnings.length);
    });

    it('adds the name to a block that has other members, and keeps them', () => {
        const text = withProduction([ '"DOCUMENT_STORE": { "bindingName": "DOCS" },' ]);
        const result = plan({ text, environments: [ 'production' ] });

        assertEqual(
            JSON.stringify({ bindingName: 'DOCS', databaseName: 'my-site-document-store' }),
            JSON.stringify(parseJsonc(result.text).environments.production.DOCUMENT_STORE),
        );
        assertMatches('"DOCUMENT_STORE": { "bindingName": "DOCS", "databaseName": "my-site-document-store" },', result.text);
    });

    it('adds the name to an empty block', () => {
        const text = withProduction([ '"DOCUMENT_STORE": {},' ]);
        const result = plan({ text, environments: [ 'production' ] });

        assertEqual(
            JSON.stringify({ databaseName: 'my-site-document-store' }),
            JSON.stringify(parseJsonc(result.text).environments.production.DOCUMENT_STORE),
        );
    });

    // readConfig() builds an environment's values from the manifest defaults
    // and its own block. A section at the top level is not part of them.
    it('ignores a section at the file\'s top level', () => {
        const text = CONFIG.replace(
            '    "name": "my-site",\n',
            '    "name": "my-site",\n    "DOCUMENT_STORE": { "databaseName": "shared-by-mistake" },\n',
        );
        const result = plan({ text, environments: [ 'production' ] });
        const parsed = parseJsonc(result.text);

        assertEqual('shared-by-mistake', parsed.DOCUMENT_STORE.databaseName);
        assertEqual('my-site-document-store', parsed.environments.production.DOCUMENT_STORE.databaseName);
    });

    it('writes a placeholder and warns when the environment names no Worker', () => {
        const missing = plan({ text: CONFIG.replace('            "WORKER": { "name": "my-site-staging" }\n', ''), environments: [ 'staging' ] });

        assertEqual('staging DOCUMENT_STORE.databaseName replace-with-document-store-name', describeChanges(missing.changes));
        assertEqual(1, missing.warnings.length);
        assertMatches('environments.staging.DOCUMENT_STORE.databaseName', missing.warnings[0]);
        assertMatches(FILEPATH, missing.warnings[0]);
        assertMatches('"replace-with-document-store-name"', missing.warnings[0]);

        const placeholder = plan({
            text: CONFIG.replace('"name": "my-site-staging"', '"name": "replace-with-worker-name"'),
            resources: [ NOTES_NAMESPACE ],
            environments: [ 'staging' ],
        });

        assertEqual(
            'staging NOTES.kvNamespace.namespaceName replace-with-notes-kv-namespace-name',
            describeChanges(placeholder.changes),
        );
        assertEqual(1, placeholder.warnings.length);
    });

    it('changes nothing with no resources, or in a file with no environments', () => {
        assertEqual(CONFIG, plan({ resources: [] }).text);

        const empty = '{\n    "name": "my-site"\n}\n';
        const result = plan({ text: empty });

        assertEqual(empty, result.text);
        assertEqual(0, result.changes.length);
    });

    describe('a file it can\'t edit safely', ({ it }) => {
        it('refuses a path segment that is not an object, with the member to set', () => {
            const cases = [
                [ withProduction([ '"DOCUMENT_STORE": "my-site-document-store",' ]), [ DOCUMENT_STORE ], 'environments.production.DOCUMENT_STORE is not an object' ],
                [ withProduction([ '"DOCUMENT_STORE": [],' ]), [ DOCUMENT_STORE ], 'environments.production.DOCUMENT_STORE is not an object' ],
                [ withProduction([ '"NOTES": { "kvNamespace": null },' ]), [ NOTES_NAMESPACE ], 'environments.production.NOTES.kvNamespace is not an object' ],
            ];

            for (const [ text, resources, problem ] of cases) {
                const error = catchRefusal({ text, resources, environments: [ 'production' ] });

                assertEqual('UsageError', error?.name, problem);
                assertMatches(problem, error.message);
                assertMatches('Nothing was written', error.message);
                assertMatches(FILEPATH, error.message);
                assertMatches(`environments.production.${ resources[0].config }.`, error.message);
            }
        });

        it('lists every member it would have added, with its value', () => {
            const text = withProduction([ '"DOCUMENT_STORE": 7,' ]);
            const error = catchRefusal({ text, resources: [ DOCUMENT_STORE, NOTES_NAMESPACE ] });

            assertMatches('    environments.production.DOCUMENT_STORE.databaseName: "my-site-document-store"\n', error.message);
            assertMatches('    environments.production.NOTES.kvNamespace.namespaceName: "my-site-notes-kv-namespace"\n', error.message);
            assertMatches('    environments.staging.DOCUMENT_STORE.databaseName: "my-site-staging-document-store"\n', error.message);
        });

        it('refuses an environment the file lacks, or one that is not an object', () => {
            const absent = catchRefusal({ environments: [ 'preview' ] });

            assertEqual('UsageError', absent?.name);
            assertMatches('environments.preview is not an object', absent.message);

            const notAnObject = catchRefusal({ text: CONFIG.replace('"staging": {\n            "WORKER": { "name": "my-site-staging" }\n        }', '"staging": null') });

            assertEqual('UsageError', notAnObject?.name);
            assertMatches('environments.staging is not an object', notAnObject.message);
        });

        it('refuses text the project\'s parser can\'t read, with the members to set', () => {
            const error = catchRefusal({ text: '{ "environments": ', resources: [ DOCUMENT_STORE, NOTES_NAMESPACE ] });

            assertEqual('UsageError', error?.name);
            assertMatches(`Unable to parse JSONC in ${ FILEPATH }`, error.message);
            assertMatches('Nothing was written', error.message);
            assertMatches('environments.<environment>.DOCUMENT_STORE.databaseName', error.message);
            assertMatches('environments.<environment>.NOTES.kvNamespace.namespaceName', error.message);
        });

        it('refuses an edit the parser reads as something else', () => {
            // A parser that reads the edited text as the text before it.
            const before = parseJsonc(CONFIG);
            const error = catchRefusal({ parseJsonc: () => structuredClone(before), environments: [ 'production' ] });

            assertEqual('UsageError', error?.name);
            assertMatches('the edit would change more than those members', error.message);
        });

        it('refuses text the scanner can\'t follow, though the parser reads it', () => {
            // The stand-in parser takes a comma before a closing brace; the
            // scanner then finds no key where it expects one.
            const text = CONFIG.replace('"WORKER": { "name": "my-site-staging" }\n', '"WORKER": { "name": "my-site-staging" },,\n');
            const error = catchRefusal({ text, parseJsonc: () => parseJsonc(CONFIG), environments: [ 'staging' ] });

            assertEqual('UsageError', error?.name);
            assertMatches('Nothing was written', error.message);
        });
    });

    // The names written here are the ones provisioning accepts, and suggests.
    describe('with `kixx-dev cloudflare provision`', ({ it }) => {
        const PROJECT = '/projects/my-site';

        const INSTALLATION = Object.freeze({
            kvNamespaces: [ { owner: 'kixx', config: 'KEY_VALUE_STORE' }, { owner: 'notes', config: 'NOTES.kvNamespace' } ],
            d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
            durableObjects: [],
            targets: {
                cloudflare: {
                    configDefaults: {
                        KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                        NOTES: { kvNamespace: { bindingName: 'NOTES_KV' } },
                        DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' },
                    },
                },
            },
        });

        const tooling = {
            tooling: { parseJsonc, parseSecretsManifest, readInstallation: async () => INSTALLATION },
            createProjectFileSystem: (directory) => ({ directory }),
            loadConfigReader: async () => ({
                readConfig: (config, environment, { defaults }) => ({ env: merge(defaults, config.environments[environment]) }),
            }),
        };

        async function readEnvironment(text) {
            return await readCloudflareEnvironment({
                projectDirectory: PROJECT,
                environment: 'production',
                tooling,
                config: {},
                secrets: {},
                env: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' },
                fileSystem: createMemoryFileSystem({
                    [`${ PROJECT }/cloudflare-config.jsonc`]: text,
                    [`${ PROJECT }/example.env.secrets`]: '',
                }),
            });
        }

        it('lists the plugins\' KV namespaces and D1 databases, and not core\'s', () => {
            assertEqual(
                JSON.stringify([ NOTES_NAMESPACE, DOCUMENT_STORE ]),
                JSON.stringify(listPluginResources(INSTALLATION)),
            );
            assertEqual(JSON.stringify([ DOCUMENT_STORE ]), JSON.stringify(listPluginResources(INSTALLATION, [ 'doc-store' ])));
            assertEqual('[]', JSON.stringify(listPluginResources(INSTALLATION, [])));
        });

        it('lists no D1 database for a core that resolves none', () => {
            const installation = { kvNamespaces: [ { owner: 'notes', config: 'NOTES.kvNamespace' } ] };

            assertEqual(JSON.stringify([ NOTES_NAMESPACE ]), JSON.stringify(listPluginResources(installation)));
        });

        it('writes blocks provisioning accepts, each with its name recorded and no id (PLUG-3)', async () => {
            const { text } = plan({ resources: listPluginResources(INSTALLATION), environments: [ 'production' ] });
            const model = await readEnvironment(text);

            assertEqual(JSON.stringify({
                owner: 'notes',
                config: 'NOTES.kvNamespace',
                bindingName: 'NOTES_KV',
                namespaceName: 'my-site-notes-kv-namespace',
                namespaceId: null,
            }), JSON.stringify(model.kvNamespaces[1]));

            assertEqual(JSON.stringify({
                owner: 'doc-store',
                config: 'DOCUMENT_STORE',
                bindingName: 'DOCUMENT_STORE',
                databaseName: 'my-site-document-store',
                databaseId: null,
            }), JSON.stringify(model.d1Databases[0]));
        });

        it('writes the name provisioning suggests for a block with none', async () => {
            let refusal = null;

            try {
                await readEnvironment(CONFIG);
            } catch (error) {
                refusal = error;
            }

            const { changes } = plan({ resources: [ NOTES_NAMESPACE ], environments: [ 'production' ] });

            assert(refusal, 'provisioning refuses the block with no name');
            assertMatches(`such as "${ changes[0].value }"`, refusal.message);
        });
    });
});

function merge(base, override) {
    const result = { ...base };

    for (const [ key, value ] of Object.entries(override)) {
        const isObject = value && typeof value === 'object' && !Array.isArray(value);
        result[key] = isObject && result[key] && typeof result[key] === 'object' ? merge(result[key], value) : value;
    }

    return result;
}
