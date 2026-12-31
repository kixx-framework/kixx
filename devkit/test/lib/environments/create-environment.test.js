import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { CLOUDFLARE_ENVIRONMENT_BLOCK, createEnvironment } from '../../../lib/environments/create-environment.js';
import { parseJsonc } from '../../helpers/fake-parsers.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/projects/my-site';

const NODE_CONFIG = [
    '{',
    '    "name": "my-site",',
    '    // Only what has no default. Core and each plugin supply the rest.',
    '    "environments": {',
    '        "development": {',
    '            "LOGGER": { "level": "DEBUG" }',
    '        },',
    '        "production": {}',
    '    }',
    '}',
    '',
].join('\n');

const CLOUDFLARE_CONFIG = [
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
    '            },',
    '            "CONTENT_STORE": {',
    '                "kvNamespace": {',
    '                    "namespaceName": "my-site-content-store",',
    '                    "namespaceId": "replace-with-content-namespace-id"',
    '                }',
    '            }',
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const EXAMPLE_ENV = '# Non-secret environment variables.\nTRUST_PROXY=false\n';

// What 7.0.0-alpha.2 scaffolded: no rule for .kixx/.
const GITIGNORE = 'node_modules/\n.env.*.secrets\ntmp/\n';

const IGNORE_BLOCK = '# Kixx settings. Only .kixx/config.json is committed.\n.kixx/*\n!.kixx/config.json\n';

const FILEPATHS = Object.freeze({
    settings: `${ PROJECT }/.kixx/config.json`,
    nodeConfig: `${ PROJECT }/node-config.jsonc`,
    cloudflareConfig: `${ PROJECT }/cloudflare-config.jsonc`,
    exampleEnv: `${ PROJECT }/example.env`,
    gitignore: `${ PROJECT }/.gitignore`,
});

// A project as 7.0.0-alpha.2 scaffolded it: no .kixx/ and no ignore rule.
// A null removes a file; anything else replaces or adds one.
function makeProject(overrides) {
    const files = {
        [FILEPATHS.nodeConfig]: NODE_CONFIG,
        [FILEPATHS.cloudflareConfig]: CLOUDFLARE_CONFIG,
        [FILEPATHS.exampleEnv]: EXAMPLE_ENV,
        [FILEPATHS.gitignore]: GITIGNORE,
    };

    for (const [ pathname, text ] of Object.entries(overrides ?? {})) {
        if (text === null) {
            delete files[`${ PROJECT }/${ pathname }`];
        } else {
            files[`${ PROJECT }/${ pathname }`] = text;
        }
    }

    const fileSystem = createMemoryFileSystem(files);
    const written = [];

    return {
        files: fileSystem.files,
        written,
        fileSystem: {
            ...fileSystem,
            async writeFile(filepath, text) {
                written.push(filepath);
                await fileSystem.writeFile(filepath, text);
            },
            async writeBinaryFile(filepath, bytes) {
                written.push(filepath);
                await fileSystem.writeBinaryFile(filepath, bytes);
            },
        },
    };
}

// A project as this version scaffolds it: production on main is recorded,
// and git ignores everything in .kixx/ but config.json.
function makeCurrentProject(overrides) {
    return makeProject({
        '.kixx/config.json': formatSettings({ app: { environments: { production: { branch: 'main' } } } }),
        '.gitignore': `${ GITIGNORE }\n${ IGNORE_BLOCK }`,
        ...overrides,
    });
}

function formatSettings(data) {
    return `${ JSON.stringify(data, null, 4) }\n`;
}

// What core alone declares, as the project's readInstallation() resolves it.
const CORE_INSTALLATION = Object.freeze({
    kvNamespaces: [
        { owner: 'kixx', config: 'KEY_VALUE_STORE' },
        { owner: 'kixx', config: 'CONTENT_STORE.kvNamespace' },
    ],
    d1Databases: [],
});

// The project's tooling bag. `reads` holds the directory of each
// installation read.
function makeTooling(installation = CORE_INSTALLATION) {
    const reads = [];

    return {
        reads,
        tooling: {
            parseJsonc,
            async readInstallation({ fileSystem }) {
                reads.push(fileSystem.directory);

                if (installation instanceof Error) {
                    throw installation;
                }

                return installation;
            },
        },
        createProjectFileSystem: (directory) => ({ directory }),
    };
}

async function create(project, args) {
    return await createEnvironment({
        projectDirectory: PROJECT,
        tooling: makeTooling(),
        fileSystem: project.fileSystem,
        ...args,
    });
}

async function catchRefusal(project, args) {
    try {
        await create(project, args);
    } catch (error) {
        return error;
    }
    return null;
}

function readText(project, pathname) {
    const value = project.files.get(`${ PROJECT }/${ pathname }`);

    return typeof value === 'string' || value === undefined ? value : new TextDecoder().decode(value);
}

function listActions(result) {
    return result.files.map(({ path, action }) => `${ path } ${ action }`).join('\n');
}


describe('environments/create-environment createEnvironment()', ({ describe }) => {

    describe('a new environment', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = makeProject();
            result = await create(project, { name: 'staging' });
        });

        it('records the branch, named after the environment, in the project\'s settings', () => {
            assertEqual(
                formatSettings({ app: { environments: { staging: { branch: 'staging' } } } }),
                readText(project, '.kixx/config.json'),
            );
        });

        it('adds an empty block to node-config.jsonc and keeps every other byte', () => {
            assertEqual(
                NODE_CONFIG.replace('        "production": {}\n', '        "production": {},\n        "staging": {}\n'),
                readText(project, 'node-config.jsonc'),
            );
        });

        it('adds the placeholder block to cloudflare-config.jsonc and keeps every other byte', () => {
            const block = [
                '        },',
                '        "staging": {',
                '            "WORKER": { "name": "my-site-staging" },',
                '            "KEY_VALUE_STORE": {',
                '                "namespaceName": "my-site-staging-key-value-store",',
                '                "namespaceId": "replace-with-key-value-namespace-id"',
                '            },',
                '            "CONTENT_STORE": {',
                '                "kvNamespace": {',
                '                    "namespaceName": "my-site-staging-content-store",',
                '                    "namespaceId": "replace-with-content-namespace-id"',
                '                }',
                '            }',
                '        }',
                '    }',
                '}',
                '',
            ].join('\n');

            assertEqual(
                CLOUDFLARE_CONFIG.replace('        }\n    }\n}\n', block),
                readText(project, 'cloudflare-config.jsonc'),
            );
        });

        it('creates .env.staging as a copy of example.env', () => {
            assertEqual(EXAMPLE_ENV, readText(project, '.env.staging'));
        });

        it('adds the two ignore lines to .gitignore under a comment', () => {
            assertEqual(`${ GITIGNORE }\n${ IGNORE_BLOCK }`, readText(project, '.gitignore'));
        });

        it('returns the environment, each file with what happened to it, the next steps, and the note', () => {
            assertEqual('name,branch,origin,files,nextSteps,warnings', Object.keys(result).join(','));
            assertEqual('staging', result.name);
            assertEqual('staging', result.branch);
            assertEqual(null, result.origin);

            assertEqual(
                [
                    '.kixx/config.json created',
                    'node-config.jsonc updated',
                    'cloudflare-config.jsonc updated',
                    '.env.staging created',
                    '.gitignore updated',
                ].join('\n'),
                listActions(result),
            );

            assertEqual(
                [
                    'Commit the changes:\n'
                    + '    git add .kixx/config.json node-config.jsonc cloudflare-config.jsonc .env.staging .gitignore\n'
                    + '    git commit -m "Set up the staging environment"',
                    'Create the "staging" branch, unless it exists, and push it:\n'
                    + '    git branch staging\n'
                    + '    git push -u origin staging',
                    'Keep the environment\'s deploy key in the KIXX_DEPLOY_KEY environment variable, or at '
                    + 'app.environments.staging.deployKey in .kixx/secrets.json. On Cloudflare, provisioning makes one '
                    + 'there when you have none, and sets its hash as the Worker\'s DEPLOY_KEY_HASH secret. On a '
                    + 'Node.js or Deno host, make one and set the hash as DEPLOY_KEY_HASH in the server\'s secrets:\n'
                    + '    kixx-dev deploy-key generate',
                    'Record the site origin, once the environment has one:\n'
                    + '    kixx-dev env create staging --origin <url>',
                    'Create the environment on Cloudflare:\n'
                    + '    kixx-dev cloudflare provision -e staging',
                ].join('\n---\n'),
                result.nextSteps.join('\n---\n'),
            );

            assertEqual(1, result.warnings.length);
            assertMatches('a new code fingerprint', result.warnings[0]);
            assertMatches('refuses content-only publishes', result.warnings[0]);
            assertMatches('a new build id', result.warnings[0]);
        });

        it('writes nothing and reports every file unchanged when run again', async () => {
            const snapshot = JSON.stringify([ ...project.files ]);

            project.written.length = 0;

            const again = await create(project, { name: 'staging' });

            assertEqual(0, project.written.length);
            assertEqual(snapshot, JSON.stringify([ ...project.files ]));
            assert(again.files.every(({ action }) => action === 'unchanged'), listActions(again));
            assertEqual(5, again.files.length);
            assertEqual(0, again.warnings.length);
            assert(!again.nextSteps.some((step) => step.includes('git add')), 'a commit step with nothing to commit');
        });
    });

    describe('the branch and the site origin', ({ it }) => {
        it('records --branch and --origin, the origin in its stored form', async () => {
            const project = makeProject();

            const result = await create(project, { name: 'preview', branch: 'release/next', origin: 'HTTPS://Preview.Example.com/' });

            assertEqual('release/next', result.branch);
            assertEqual('https://preview.example.com', result.origin);
            assertEqual(
                formatSettings({ app: { environments: { preview: { branch: 'release/next', origin: 'https://preview.example.com' } } } }),
                readText(project, '.kixx/config.json'),
            );
            assert(!result.nextSteps.some((step) => step.includes('--origin')), 'an origin step with an origin recorded');
            assertMatches('git branch release/next', result.nextSteps[1]);
        });

        it('records main for production, and prints no branch step for it', async () => {
            const project = makeProject();

            const result = await create(project, { name: 'production' });

            assertEqual('main', result.branch);
            assertEqual(
                formatSettings({ app: { environments: { production: { branch: 'main' } } } }),
                readText(project, '.kixx/config.json'),
            );
            assert(!result.nextSteps.some((step) => step.includes('git branch') || step.includes('git push')), 'a branch step for main');
        });

        it('accepts two environments on one branch', async () => {
            const project = makeCurrentProject();

            const result = await create(project, { name: 'deno-host', branch: 'main', origin: 'https://deno.example.com' });

            assertEqual('main', result.branch);
            assertEqual(
                formatSettings({
                    app: {
                        environments: {
                            'production': { branch: 'main' },
                            'deno-host': { branch: 'main', origin: 'https://deno.example.com' },
                        },
                    },
                }),
                readText(project, '.kixx/config.json'),
            );
            assertEqual(EXAMPLE_ENV, readText(project, '.env.deno-host'));
            assertMatches('"deno-host": {}', readText(project, 'node-config.jsonc'));
            assertMatches('"name": "my-site-deno-host"', readText(project, 'cloudflare-config.jsonc'));
        });

        it('keeps every other key of the settings file', async () => {
            const settings = {
                editor: 'vim',
                app: {
                    name: 'my-site',
                    environments: {
                        production: { branch: 'main', origin: 'https://www.example.com', note: 'live' },
                    },
                },
            };

            const project = makeCurrentProject({ '.kixx/config.json': formatSettings(settings) });

            await create(project, { name: 'staging' });

            settings.app.environments.staging = { branch: 'staging' };

            assertEqual(formatSettings(settings), readText(project, '.kixx/config.json'));
        });

        it('keeps a recorded branch and adds only the origin', async () => {
            const project = makeCurrentProject({
                '.kixx/config.json': formatSettings({ app: { environments: { staging: { branch: 'next' } } } }),
            });

            const result = await create(project, { name: 'staging', origin: 'https://staging.example.com' });

            assertEqual('next', result.branch);
            assertEqual(
                formatSettings({ app: { environments: { staging: { branch: 'next', origin: 'https://staging.example.com' } } } }),
                readText(project, '.kixx/config.json'),
            );
        });

        it('keeps a recorded origin as it is written, and reports its stored form', async () => {
            const settings = formatSettings({ app: { environments: { staging: { branch: 'staging', origin: 'https://Staging.example.com/' } } } });
            const project = makeCurrentProject({ '.kixx/config.json': settings });

            const result = await create(project, { name: 'staging', origin: 'https://staging.example.com' });

            assertEqual('https://staging.example.com', result.origin);
            assertEqual(settings, readText(project, '.kixx/config.json'));
            assertEqual('.kixx/config.json unchanged', listActions(result).split('\n')[0]);
        });

        it('counts a null as not recorded', async () => {
            const project = makeCurrentProject({
                '.kixx/config.json': formatSettings({ app: { environments: { staging: { branch: null, origin: null } } } }),
            });

            const result = await create(project, { name: 'staging' });

            assertEqual('staging', result.branch);
            assertEqual(null, result.origin);
            assertEqual(
                formatSettings({ app: { environments: { staging: { branch: 'staging', origin: null } } } }),
                readText(project, '.kixx/config.json'),
            );
        });

        it('reads the settings of a project that has an environment named constructor', async () => {
            const settings = { app: { environments: { constructor: { branch: 'main' }, production: { branch: 'main' } } } };
            const project = makeCurrentProject({ '.kixx/config.json': formatSettings(settings) });

            await create(project, { name: 'staging' });

            settings.app.environments.staging = { branch: 'staging' };

            assertEqual(formatSettings(settings), readText(project, '.kixx/config.json'));
        });
    });

    describe('env create production --origin', ({ it }) => {
        it('adds only the origin, and .env.production, in a project this version scaffolded', async () => {
            const project = makeCurrentProject();
            const gitignore = readText(project, '.gitignore');

            const result = await create(project, { name: 'production', origin: 'https://www.example.com' });

            assertEqual(
                formatSettings({ app: { environments: { production: { branch: 'main', origin: 'https://www.example.com' } } } }),
                readText(project, '.kixx/config.json'),
            );
            assertEqual(EXAMPLE_ENV, readText(project, '.env.production'));

            assertEqual(NODE_CONFIG, readText(project, 'node-config.jsonc'));
            assertEqual(CLOUDFLARE_CONFIG, readText(project, 'cloudflare-config.jsonc'));
            assertEqual(gitignore, readText(project, '.gitignore'));

            assertEqual(
                [
                    '.kixx/config.json updated',
                    'node-config.jsonc unchanged',
                    'cloudflare-config.jsonc unchanged',
                    '.env.production created',
                    '.gitignore unchanged',
                ].join('\n'),
                listActions(result),
            );
            assertEqual(`${ FILEPATHS.settings },${ PROJECT }/.env.production`, project.written.join(','));
            assertMatches('git add .kixx/config.json .env.production\n', result.nextSteps[0]);
        });

        it('creates the settings file and adds the ignore lines in a project 7.0.0-alpha.2 scaffolded', async () => {
            const project = makeProject();

            const result = await create(project, { name: 'production', origin: 'https://www.example.com' });

            assertEqual(
                formatSettings({ app: { environments: { production: { branch: 'main', origin: 'https://www.example.com' } } } }),
                readText(project, '.kixx/config.json'),
            );
            assertEqual(EXAMPLE_ENV, readText(project, '.env.production'));
            assertEqual(`${ GITIGNORE }\n${ IGNORE_BLOCK }`, readText(project, '.gitignore'));

            assertEqual(NODE_CONFIG, readText(project, 'node-config.jsonc'));
            assertEqual(CLOUDFLARE_CONFIG, readText(project, 'cloudflare-config.jsonc'));

            assertEqual(
                [
                    '.kixx/config.json created',
                    'node-config.jsonc unchanged',
                    'cloudflare-config.jsonc unchanged',
                    '.env.production created',
                    '.gitignore updated',
                ].join('\n'),
                listActions(result),
            );
        });

        it('writes nothing when run again, and refuses another origin', async () => {
            const project = makeCurrentProject();

            await create(project, { name: 'production', origin: 'https://www.example.com' });

            const snapshot = JSON.stringify([ ...project.files ]);

            project.written.length = 0;

            const again = await create(project, { name: 'production', origin: 'https://www.example.com' });
            const error = await catchRefusal(project, { name: 'production', origin: 'https://other.example.com' });

            assert(again.files.every(({ action }) => action === 'unchanged'), listActions(again));

            assertEqual('UsageError', error?.name);
            assertMatches('already records the origin "https://www.example.com"', error.message);
            assertMatches('--origin gave "https://other.example.com"', error.message);
            assertMatches(`edit app.environments.production.origin in ${ FILEPATHS.settings }`, error.message);

            assertEqual(0, project.written.length);
            assertEqual(snapshot, JSON.stringify([ ...project.files ]));
        });
    });

    describe('the app\'s config files', ({ it }) => {
        it('leaves a project with no cloudflare-config.jsonc without one', async () => {
            const project = makeProject({ 'cloudflare-config.jsonc': null });

            const result = await create(project, { name: 'staging' });

            assertEqual(undefined, readText(project, 'cloudflare-config.jsonc'));
            assertEqual(
                '.kixx/config.json created\nnode-config.jsonc updated\n.env.staging created\n.gitignore updated',
                listActions(result),
            );
            assertMatches('git add .kixx/config.json node-config.jsonc .env.staging .gitignore\n', result.nextSteps[0]);
            assert(!result.nextSteps.some((step) => step.includes('cloudflare provision')), 'a provision step for a Node.js project');
        });

        it('leaves a block that is already there alone', async () => {
            const nodeConfig = NODE_CONFIG.replace('"production": {}', '"production": {},\n        "staging": { "LOGGER": { "level": "INFO" } }');
            const project = makeProject({ 'node-config.jsonc': nodeConfig });

            const result = await create(project, { name: 'staging' });

            assertEqual(nodeConfig, readText(project, 'node-config.jsonc'));
            assertEqual('node-config.jsonc unchanged', listActions(result).split('\n')[1]);
        });

        it('names the production Worker after the app, when production has no block', async () => {
            const project = makeProject({
                'cloudflare-config.jsonc': '{\n    "name": "my-site",\n    "environments": {\n    }\n}\n',
            });

            await create(project, { name: 'production' });

            const { production } = parseJsonc(readText(project, 'cloudflare-config.jsonc')).environments;

            assertEqual('my-site', production.WORKER.name);
            assertEqual('my-site-key-value-store', production.KEY_VALUE_STORE.namespaceName);
            assertEqual('my-site-content-store', production.CONTENT_STORE.kvNamespace.namespaceName);
        });

        it('refuses a Worker name over 63 characters, and writes nothing', async () => {
            const appName = 'a'.repeat(55);
            const project = makeProject({ 'cloudflare-config.jsonc': CLOUDFLARE_CONFIG.replace('"name": "my-site",', `"name": "${ appName }",`) });

            const error = await catchRefusal(project, { name: 'staging-2' });

            assertEqual('UsageError', error?.name);
            assertMatches(`"${ appName }-staging-2", which is 65 characters`, error.message);
            assertMatches('63 at most', error.message);
            assertEqual(0, project.written.length);

            // 63 is allowed.
            await create(project, { name: 'staging' });

            assertMatches(`"name": "${ appName }-staging"`, readText(project, 'cloudflare-config.jsonc'));
        });

        it('refuses a cloudflare-config.jsonc with no name, and writes nothing', async () => {
            const project = makeProject({ 'cloudflare-config.jsonc': '{\n    "environments": {}\n}\n' });

            const error = await catchRefusal(project, { name: 'staging' });

            assertEqual('UsageError', error?.name);
            assertMatches(`${ FILEPATHS.cloudflareConfig } has no "name"`, error.message);
            assertEqual(0, project.written.length);
        });

        it('refuses a project with no node-config.jsonc, and writes nothing', async () => {
            const project = makeProject({ 'node-config.jsonc': null });

            const error = await catchRefusal(project, { name: 'staging' });

            assertEqual('UsageError', error?.name);
            assertMatches(`no node-config.jsonc (looked for ${ FILEPATHS.nodeConfig })`, error.message);
            assertEqual(0, project.written.length);
        });

        it('refuses a file the project\'s parser cannot read, and writes nothing', async () => {
            const project = makeProject({ 'node-config.jsonc': '{ "environments": ' });

            const error = await catchRefusal(project, { name: 'staging' });

            assertEqual('UsageError', error?.name);
            assertMatches(`Unable to parse JSONC in ${ FILEPATHS.nodeConfig }: Invalid JSONC: `, error.message);
            assertEqual(0, project.written.length);
        });

        it('prints the block to add by hand for a file with no environments object, and writes nothing', async () => {
            const cases = [
                [ '{\n    "name": "my-site"\n}\n', 'there is no member at "environments"' ],
                [ '{\n    "name": "my-site",\n    "environments": []\n}\n', 'the value at "environments" is not an object' ],
            ];

            for (const [ text, problem ] of cases) {
                const project = makeProject({ 'cloudflare-config.jsonc': text });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchRefusal(project, { name: 'staging' });

                assertEqual('UsageError', error?.name, text);
                assertMatches(`Unable to add the "staging" environment to ${ FILEPATHS.cloudflareConfig }: ${ problem }.`, error.message);
                assertMatches('Nothing was written.', error.message);
                assertMatches('    "staging": {\n        "WORKER": { "name": "my-site-staging" },\n', error.message);
                assertMatches('\n    }\n', error.message);
                assertEqual(0, project.written.length);
            }
        });

        it('refuses an edit that would land in the wrong object, and writes nothing', async () => {
            // The parser reads the second "environments"; the edit would go
            // into the first.
            const nodeConfig = '{\n    "environments": {\n        "old": {}\n    },\n    "environments": {\n        "production": {}\n    }\n}\n';
            const project = makeProject({ 'node-config.jsonc': nodeConfig });

            const error = await catchRefusal(project, { name: 'staging' });

            assertEqual('UsageError', error?.name);
            assertMatches(`to ${ FILEPATHS.nodeConfig }: the edit would change more than that one block.`, error.message);
            assertMatches('\n\n    "staging": {}\n', error.message);
            assertEqual(0, project.written.length);
            assertEqual(nodeConfig, readText(project, 'node-config.jsonc'));
        });

        it('reads the installation once for a new environment of a Cloudflare project, and writes the file once', async () => {
            const project = makeProject();
            const tooling = makeTooling();

            await create(project, { name: 'staging', tooling });

            assertEqual(PROJECT, tooling.reads.join(','));
            assertEqual(1, project.written.filter((filepath) => filepath === FILEPATHS.cloudflareConfig).length);
        });

        it('reads no installation for an environment the file already has, and leaves it as it is', async () => {
            // A plugin is installed, and production names no database.
            const project = makeCurrentProject();
            const tooling = makeTooling({
                ...CORE_INSTALLATION,
                d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
            });

            const result = await create(project, { name: 'production', tooling });

            assertEqual(0, tooling.reads.length);
            assertEqual(CLOUDFLARE_CONFIG, readText(project, 'cloudflare-config.jsonc'));
            assertEqual('cloudflare-config.jsonc unchanged', listActions(result).split('\n')[2]);
        });

        it('reads no installation in a project with no cloudflare-config.jsonc', async () => {
            const project = makeProject({ 'cloudflare-config.jsonc': null });
            const tooling = makeTooling();

            await create(project, { name: 'staging', tooling });

            assertEqual(0, tooling.reads.length);
        });

        it('keeps the placeholder block as one piece of JSON with the Worker\'s name in three places', () => {
            const block = JSON.parse(CLOUDFLARE_ENVIRONMENT_BLOCK);

            assertEqual('<worker>', block.WORKER.name);
            assertEqual('<worker>-key-value-store', block.KEY_VALUE_STORE.namespaceName);
            assertEqual('<worker>-content-store', block.CONTENT_STORE.kvNamespace.namespaceName);
            assertEqual('replace-with-key-value-namespace-id', block.KEY_VALUE_STORE.namespaceId);
            assertEqual('replace-with-content-namespace-id', block.CONTENT_STORE.kvNamespace.namespaceId);
        });
    });

    // PLUG-3: an environment made after a plugin was installed gets the
    // plugin's config, so it can be provisioned with no hand edit.
    describe('a project with plugins that declare Cloudflare resources', ({ it }) => {
        const INSTALLATION = Object.freeze({
            kvNamespaces: [ ...CORE_INSTALLATION.kvNamespaces, { owner: 'notes', config: 'NOTES.kvNamespace' } ],
            d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
        });

        it('writes core\'s block and each plugin resource\'s name, in one write (PLUG-3)', async () => {
            const project = makeProject();
            const result = await create(project, { name: 'staging', tooling: makeTooling(INSTALLATION) });

            const block = [
                '        },',
                '        "staging": {',
                '            "WORKER": { "name": "my-site-staging" },',
                '            "KEY_VALUE_STORE": {',
                '                "namespaceName": "my-site-staging-key-value-store",',
                '                "namespaceId": "replace-with-key-value-namespace-id"',
                '            },',
                '            "CONTENT_STORE": {',
                '                "kvNamespace": {',
                '                    "namespaceName": "my-site-staging-content-store",',
                '                    "namespaceId": "replace-with-content-namespace-id"',
                '                }',
                '            },',
                '            "NOTES": {',
                '                "kvNamespace": {',
                '                    "namespaceName": "my-site-staging-notes-kv-namespace"',
                '                }',
                '            },',
                '            "DOCUMENT_STORE": {',
                '                "databaseName": "my-site-staging-document-store"',
                '            }',
                '        }',
                '    }',
                '}',
                '',
            ].join('\n');

            assertEqual(CLOUDFLARE_CONFIG.replace('        }\n    }\n}\n', block), readText(project, 'cloudflare-config.jsonc'));
            assertEqual(1, project.written.filter((filepath) => filepath === FILEPATHS.cloudflareConfig).length);
            assertEqual('cloudflare-config.jsonc updated', listActions(result).split('\n')[2]);
            assertEqual('name,branch,origin,files,nextSteps,warnings', Object.keys(result).join(','));
            assertEqual(1, result.warnings.length);
        });

        it('names the production resources after the app, when production has no block', async () => {
            const project = makeProject({
                'cloudflare-config.jsonc': '{\n    "name": "my-site",\n    "environments": {\n    }\n}\n',
            });

            await create(project, { name: 'production', tooling: makeTooling(INSTALLATION) });

            const { production } = parseJsonc(readText(project, 'cloudflare-config.jsonc')).environments;

            assertEqual('my-site-document-store', production.DOCUMENT_STORE.databaseName);
            assertEqual('databaseName', Object.keys(production.DOCUMENT_STORE).join(','));
            assertEqual('my-site-notes-kv-namespace', production.NOTES.kvNamespace.namespaceName);
        });

        it('names each R2 bucket, a shared one after the app, and leaves the other environments as they are (CF-1)', async () => {
            const project = makeProject();

            const tooling = makeTooling({
                ...CORE_INSTALLATION,
                r2Buckets: [ { owner: 'albums', configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ],
                targets: { cloudflare: { configDefaults: { ALBUMS: { buckets: { exports: {}, media: {} } } } } },
            });

            await create(project, { name: 'staging', tooling });

            const { production, staging } = parseJsonc(readText(project, 'cloudflare-config.jsonc')).environments;

            assertEqual(JSON.stringify({
                buckets: { exports: { bucketName: 'my-site-staging-exports' }, media: { bucketName: 'my-site-media' } },
            }), JSON.stringify(staging.ALBUMS));
            assertEqual(JSON.stringify(parseJsonc(CLOUDFLARE_CONFIG).environments.production), JSON.stringify(production));
        });

        it('leaves the other environments as they are', async () => {
            const project = makeProject();

            await create(project, { name: 'staging', tooling: makeTooling(INSTALLATION) });

            const { production } = parseJsonc(readText(project, 'cloudflare-config.jsonc')).environments;

            assertEqual(JSON.stringify(parseJsonc(CLOUDFLARE_CONFIG).environments.production), JSON.stringify(production));
        });

        it('reads a project whose core resolves no D1 databases', async () => {
            const project = makeProject();
            const { kvNamespaces } = INSTALLATION;

            await create(project, { name: 'staging', tooling: makeTooling({ kvNamespaces }) });

            const { staging } = parseJsonc(readText(project, 'cloudflare-config.jsonc')).environments;

            assertEqual('my-site-staging-notes-kv-namespace', staging.NOTES.kvNamespace.namespaceName);
            assertEqual(undefined, staging.DOCUMENT_STORE);
        });

        it('lets the project\'s error through when its manifests are not valid, and writes nothing', async () => {
            const project = makeProject();
            const invalid = new Error('plugins/notes/plugin.json is not valid');

            invalid.name = 'ValidationError';

            const error = await catchRefusal(project, { name: 'staging', tooling: makeTooling(invalid) });

            assertEqual(invalid, error);
            assertEqual(0, project.written.length);
        });
    });

    describe('.env.<name>', ({ it }) => {
        it('leaves an existing file alone', async () => {
            const project = makeProject({ '.env.staging': 'TRUST_PROXY=true\n' });

            const result = await create(project, { name: 'staging' });

            assertEqual('TRUST_PROXY=true\n', readText(project, '.env.staging'));
            assertEqual('.env.staging unchanged', listActions(result).split('\n')[3]);
        });

        it('copies example.env byte for byte', async () => {
            const bytes = Uint8Array.from([ 0x41, 0x3d, 0xff, 0xfe, 0x0d, 0x0a ]);
            const project = makeProject({ 'example.env': bytes });

            await create(project, { name: 'staging' });

            assertEqual(bytes.join(','), project.files.get(`${ PROJECT }/.env.staging`).join(','));
        });

        it('creates none, and says so, in a project with no example.env', async () => {
            const project = makeProject({ 'example.env': null });

            const result = await create(project, { name: 'staging' });

            assertEqual(undefined, readText(project, '.env.staging'));
            assert(!listActions(result).includes('.env.staging'), listActions(result));
            assertEqual(2, result.warnings.length);
            assertMatches('no example.env to copy, so no .env.staging was created', result.warnings[0]);
            assertMatches('a new code fingerprint', result.warnings[1]);
        });
    });

    describe('.gitignore', ({ it }) => {
        it('creates the file when the project has none', async () => {
            const project = makeProject({ '.gitignore': null });

            const result = await create(project, { name: 'staging' });

            assertEqual(IGNORE_BLOCK, readText(project, '.gitignore'));
            assertEqual('.gitignore created', listActions(result).split('\n')[4]);
        });

        it('appends both lines when only one is there', async () => {
            for (const line of [ '.kixx/*', '!.kixx/config.json' ]) {
                const project = makeProject({ '.gitignore': `tmp/\n${ line }\n` });

                // eslint-disable-next-line no-await-in-loop
                await create(project, { name: 'staging' });

                assertEqual(`tmp/\n${ line }\n\n${ IGNORE_BLOCK }`, readText(project, '.gitignore'));
            }
        });

        it('ends the last line before it appends, and keeps CRLF line endings', async () => {
            const unended = makeProject({ '.gitignore': 'tmp/' });
            const crlf = makeProject({ '.gitignore': 'node_modules/\r\ntmp/\r\n' });

            await create(unended, { name: 'staging' });
            await create(crlf, { name: 'staging' });

            assertEqual(`tmp/\n\n${ IGNORE_BLOCK }`, readText(unended, '.gitignore'));
            assertEqual(
                `node_modules/\r\ntmp/\r\n\r\n${ IGNORE_BLOCK.replaceAll('\n', '\r\n') }`,
                readText(crlf, '.gitignore'),
            );
        });

        it('reads a line with spaces after it as git does', async () => {
            const gitignore = 'tmp/\n.kixx/*  \n!.kixx/config.json\t\n';
            const project = makeProject({ '.gitignore': gitignore });

            const result = await create(project, { name: 'staging' });

            assertEqual(gitignore, readText(project, '.gitignore'));
            assertEqual('.gitignore unchanged', listActions(result).split('\n')[4]);
        });

        it('refuses a line that ignores the whole directory, and writes nothing', async () => {
            for (const line of [ '.kixx', '.kixx/', '/.kixx', '/.kixx/' ]) {
                const project = makeProject({ '.gitignore': `tmp/\n${ line }\n` });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchRefusal(project, { name: 'staging' });

                assertEqual('UsageError', error?.name, line);
                assertMatches(`${ FILEPATHS.gitignore } ignores the whole .kixx directory with the line "${ line }"`, error.message);
                assertMatches('\n\n    .kixx/*\n    !.kixx/config.json\n', error.message);
                assertEqual(0, project.written.length, line);
            }
        });
    });

    describe('refusals that write nothing', ({ it }) => {
        it('refuses development, with the reason', async () => {
            const project = makeProject();

            const error = await catchRefusal(project, { name: 'development' });

            assertEqual('UsageError', error?.name);
            assertMatches('"development" is the local environment that "kixx-dev dev" runs', error.message);
            assertEqual(0, project.written.length);
        });

        // Core's readConfig() refuses every environment of a config file
        // whose "environments" has the key; a conformance test pins that.
        it('refuses the name constructor, which would stop the app', async () => {
            const project = makeProject();

            const error = await catchRefusal(project, { name: 'constructor' });

            assertEqual('UsageError', error?.name);
            assertMatches('"constructor" can\'t name an environment', error.message);
            assertMatches('would no longer start in any environment', error.message);
            assertEqual(0, project.written.length);
        });

        it('refuses a name that is not an environment name, with the rule', async () => {
            for (const name of [ 'Staging', '2fast', 'a_b', 'staging-', '../etc', '', undefined ]) {
                const project = makeProject();

                // eslint-disable-next-line no-await-in-loop
                const error = await catchRefusal(project, { name });

                assertEqual('UsageError', error?.name, String(name));
                assertMatches('is not an environment name. An environment name is 1 to 32 lowercase letters', error.message);
                assertEqual(0, project.written.length);
            }
        });

        it('refuses a --branch that is not a branch name, with the rule', async () => {
            for (const branch of [ '--upload-pack=x', 'a b', 'a..b', 'a/.b', 'a.lock/b', '' ]) {
                const project = makeProject();

                // eslint-disable-next-line no-await-in-loop
                const error = await catchRefusal(project, { name: 'staging', branch });

                assertEqual('UsageError', error?.name, branch);
                assertMatches(`The --branch value ${ JSON.stringify(branch) } is not a git branch name.`, error.message);
                assertEqual(0, project.written.length);
            }
        });

        it('refuses an --origin with credentials or a path, and never repeats a credential', async () => {
            const project = makeProject();

            const credentials = await catchRefusal(project, { name: 'staging', origin: 'https://deploy:s3cret@staging.example.com' });
            const pathname = await catchRefusal(project, { name: 'staging', origin: 'https://staging.example.com/app' });

            assertEqual('UsageError', credentials?.name);
            assertMatches('The --origin value is not valid: ', credentials.message);
            assertMatches('holds a user name or a password', credentials.message);
            assert(!credentials.message.includes('s3cret') && !credentials.message.includes('deploy:'), credentials.message);

            assertEqual('UsageError', pathname?.name);
            assertMatches('has a path, a query, or a fragment', pathname.message);
            assertEqual(0, project.written.length);
        });

        it('refuses a --branch that differs from the recorded one, naming the file and the key', async () => {
            const project = makeCurrentProject();

            const error = await catchRefusal(project, { name: 'production', branch: 'release' });

            assertEqual('UsageError', error?.name);
            assertMatches('already records the branch "main", and --branch gave "release"', error.message);
            assertMatches(`edit app.environments.production.branch in ${ FILEPATHS.settings }`, error.message);
            assertEqual(0, project.written.length);
        });

        it('does not repair a recorded branch or origin that breaks its rule', async () => {
            const branch = makeCurrentProject({
                '.kixx/config.json': formatSettings({ app: { environments: { staging: { branch: '--upload-pack=x' } } } }),
            });
            const origin = makeCurrentProject({
                '.kixx/config.json': formatSettings({ app: { environments: { staging: { branch: 'staging', origin: 'ftp://example.com' } } } }),
            });

            const branchError = await catchRefusal(branch, { name: 'staging', branch: 'staging' });
            const originError = await catchRefusal(origin, { name: 'staging' });

            assertEqual('UsageError', branchError?.name);
            assertMatches('"--upload-pack=x", is not a git branch name', branchError.message);
            assertMatches(`Edit app.environments.staging.branch in ${ FILEPATHS.settings }.`, branchError.message);

            assertEqual('UsageError', originError?.name);
            assertMatches('is not an http: or https: URL', originError.message);
            assertMatches(`Edit app.environments.staging.origin in ${ FILEPATHS.settings }.`, originError.message);

            assertEqual(0, branch.written.length + origin.written.length);
        });

        it('refuses a settings file whose app, environments, or environment is not an object', async () => {
            const cases = [
                [ { app: 7 }, 'app' ],
                [ { app: { environments: [] } }, 'app.environments' ],
                [ { app: { environments: { staging: 'staging' } } }, 'app.environments.staging' ],
            ];

            for (const [ settings, keyPath ] of cases) {
                const project = makeCurrentProject({ '.kixx/config.json': formatSettings(settings) });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchRefusal(project, { name: 'staging' });

                assertEqual('UsageError', error?.name, keyPath);
                assertMatches(`Expected ${ keyPath } to be a JSON object in ${ FILEPATHS.settings }`, error.message);
                assertEqual(0, project.written.length);
            }
        });
    });
});
