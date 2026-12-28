import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import { CLOUDFLARE_ENVIRONMENT_BLOCK } from '../../lib/environments/create-environment.js';
import { readCloudflareEnvironment } from '../../lib/cloudflare/cloudflare-environment.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import runCli from '../../lib/run-cli.js';
import captureOutput from '../helpers/capture-output.js';
import { buildProject, removeProject } from './built-project.js';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';
import { readConfig } from '../../../kixx/config/read-config.js';


// Copying the skeleton and core, and importing core, takes longer than the
// 1000ms default on a busy machine.
const TIMEOUT = { timeout: 20000 };

const CONFIG_FILE_NAMES = Object.freeze([ 'node-config.jsonc', 'cloudflare-config.jsonc' ]);

// The end of a new project's .gitignore, which a project scaffolded from
// 7.0.0-alpha.2 lacks.
const IGNORE_RULE_PATTERN = /\n# Kixx settings[^\n]*\n\.kixx\/\*\n!\.kixx\/config\.json\n$/;

// Runs the real registry, in process, with the real loader.
async function runKixxDev(argv) {
    const stdout = captureOutput();
    const stderr = captureOutput();

    const code = await runCli({
        argv,
        // Not a project, so only the directory argument can find one.
        cwd: os.tmpdir(),
        homeDirectory: path.join(os.tmpdir(), 'kixx-dev-no-such-home'),
        stdout,
        stderr,
        commands,
        groups,
        loadProjectTooling,
    });

    return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
}

// An object's keys at every depth, without its values.
function describeKeys(value) {
    if (value === null || typeof value !== 'object') {
        return null;
    }

    return Object.fromEntries(Object.keys(value).sort().map((key) => [ key, describeKeys(value[key]) ]));
}

// Whether `after` is `before` with text added at one place and nothing
// else changed.
function isInsertion(before, after) {
    let start = 0;

    while (start < before.length && before[start] === after[start]) {
        start += 1;
    }

    let end = 0;

    while (end < before.length - start && before.at(-1 - end) === after.at(-1 - end)) {
        end += 1;
    }

    return start + end === before.length && after.length > before.length;
}

async function readProjectFiles(directory, names) {
    const files = new Map();

    for (const name of names) {
        // eslint-disable-next-line no-await-in-loop
        files.set(name, await fsp.readFile(path.join(directory, name), 'utf8'));
    }

    return files;
}


// `kixx-dev env create` against a real project, whose own parser and config
// reader say what the edited files hold. The project is as 7.0.0-alpha.2
// scaffolded one: no .kixx/config.json, and no ignore rule for .kixx/.
// conformance/write-project.test.js runs the command on a new project.
describe('env create against a built project', ({ before, after, it }) => {
    let projectDirectory;
    let skeletonGitignore;
    let original;
    let edited;
    let created;

    before(async () => {
        projectDirectory = await buildProject();

        skeletonGitignore = await fsp.readFile(path.join(projectDirectory, '.gitignore'), 'utf8');
        await fsp.writeFile(path.join(projectDirectory, '.gitignore'), skeletonGitignore.replace(IGNORE_RULE_PATTERN, ''));

        original = await readProjectFiles(projectDirectory, CONFIG_FILE_NAMES);

        created = await runKixxDev([ 'env', 'create', 'staging', '--origin', 'https://staging.example.com', projectDirectory, '--json' ]);
        edited = await readProjectFiles(projectDirectory, CONFIG_FILE_NAMES);
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('sets the environment up in a project with no settings and no ignore rule', async () => {
        assertEqual(0, created.code, created.stderr);

        const { data } = JSON.parse(created.stdout);

        assertEqual('staging', data.branch);
        assertEqual('https://staging.example.com', data.origin);
        assertEqual(
            [
                '.kixx/config.json created',
                'node-config.jsonc updated',
                'cloudflare-config.jsonc updated',
                '.env.staging created',
                '.gitignore updated',
            ].join('\n'),
            data.files.map(({ path: pathname, action }) => `${ pathname } ${ action }`).join('\n'),
        );

        assertEqual(
            await fsp.readFile(path.join(projectDirectory, 'example.env'), 'utf8'),
            await fsp.readFile(path.join(projectDirectory, '.env.staging'), 'utf8'),
        );
        assertMatches(/\n\.kixx\/\*\n!\.kixx\/config\.json\n$/, await fsp.readFile(path.join(projectDirectory, '.gitignore'), 'utf8'));
    });

    // The skeleton's lines and the ones `env create` appends must not drift:
    // a new project then reports its .gitignore unchanged.
    it('gives the project the .gitignore a new project has', async () => {
        assertMatches(IGNORE_RULE_PATTERN, skeletonGitignore);
        assertEqual(skeletonGitignore, await fsp.readFile(path.join(projectDirectory, '.gitignore'), 'utf8'));
    });

    it('adds one block to each config file, as the project\'s parser reads them', () => {
        for (const name of CONFIG_FILE_NAMES) {
            const before = parseJsonc(original.get(name));
            const { staging, ...rest } = parseJsonc(edited.get(name)).environments;

            assert(staging, `${ name } has a staging block`);
            assertEqual(JSON.stringify(before.environments), JSON.stringify(rest), name);

            assert(isInsertion(original.get(name), edited.get(name)), `${ name } keeps every byte it had`);
        }
    });

    it('lets the app\'s config reader select the new environment, and the ones it had', () => {
        const nodeConfig = parseJsonc(edited.get('node-config.jsonc'));
        const cloudflareConfig = parseJsonc(edited.get('cloudflare-config.jsonc'));

        assertEqual('staging', readConfig(nodeConfig, 'staging').environment);
        assertEqual('production', readConfig(nodeConfig, 'production').environment);
        assertEqual('DEBUG', readConfig(nodeConfig, 'development').env.LOGGER.level);

        const { name, env } = readConfig(cloudflareConfig, 'staging');

        assertEqual(`${ name }-staging`, env.WORKER.name);
        assertEqual(`${ name }-staging-key-value-store`, env.KEY_VALUE_STORE.namespaceName);
        assertEqual(`${ name }-staging-content-store`, env.CONTENT_STORE.kvNamespace.namespaceName);
        assertEqual('production', readConfig(cloudflareConfig, 'production').environment);
    });

    it('writes nothing when run again', async () => {
        const again = await runKixxDev([ 'env', 'create', 'staging', '--origin', 'https://staging.example.com', projectDirectory, '--json' ]);
        const { data } = JSON.parse(again.stdout);

        assertEqual(0, again.code, again.stderr);
        assert(data.files.every(({ action }) => action === 'unchanged'), again.stdout);

        for (const [ name, text ] of await readProjectFiles(projectDirectory, CONFIG_FILE_NAMES)) {
            assertEqual(edited.get(name), text, name);
        }
    }, TIMEOUT);

    it('lists the environment with env list', async () => {
        const { code, stdout } = await runKixxDev([ 'env', 'list', projectDirectory, '--json' ]);

        assertEqual(0, code);
        assertEqual(
            JSON.stringify([
                { name: 'production', branch: 'main', origin: null },
                { name: 'staging', branch: 'staging', origin: 'https://staging.example.com' },
            ]),
            JSON.stringify(JSON.parse(stdout).data.environments),
        );
    }, TIMEOUT);

    // The block a new environment gets and the block a new project's
    // production gets are completed the same way, so they must not drift.
    it('gives a new environment a Cloudflare block with the keys of the skeleton\'s production block', () => {
        const skeleton = parseJsonc(original.get('cloudflare-config.jsonc')).environments.production;

        assertEqual(
            JSON.stringify(describeKeys(skeleton)),
            JSON.stringify(describeKeys(JSON.parse(CLOUDFLARE_ENVIRONMENT_BLOCK))),
        );
    });

    // Core's readConfig() reads an environment named constructor. The
    // refusal in lib/environments/create-environment.js stays anyway: a
    // project on 7.0.0-alpha.2 keeps a core that refuses such a file.
    it('reads an environment named constructor with core\'s readConfig()', () => {
        const config = { name: 'my-site', environments: { production: { A: 2 }, constructor: { A: 1 } } };

        assertEqual(1, readConfig(config, 'constructor').env.A);
        assertEqual(2, readConfig(config, 'production').env.A);
    });
});


// A plugin that declares a KV namespace at a nested config path and a D1
// database, and gives each its binding name, as the plugin guide says to.
const NOTES_MANIFEST = {
    name: 'notes',
    version: '1.0.0',
    core: '7.0.0',
    description: 'A fixture plugin with Cloudflare resources.',
    config: {
        keys: [ 'NOTES' ],
        defaults: {
            cloudflare: {
                NOTES: {
                    kvNamespace: { bindingName: 'NOTES_KV' },
                    database: { bindingName: 'NOTES_DB' },
                },
            },
        },
    },
    cloudflare: {
        kvNamespaces: [ { config: 'NOTES.kvNamespace' } ],
        d1Databases: [ { config: 'NOTES.database' } ],
    },
};

// PLUG-3: the project's own validator, config reader, and parser say what
// `env create` wrote for an installed plugin, and provisioning's reader
// accepts it.
describe('env create against a built project with a plugin installed', ({ before, after, it }) => {
    let projectDirectory;
    let original;
    let created;
    let edited;

    before(async () => {
        projectDirectory = await buildProject();

        await fsp.mkdir(path.join(projectDirectory, 'plugins', 'notes'), { recursive: true });
        await fsp.writeFile(
            path.join(projectDirectory, 'plugins', 'notes', 'plugin.json'),
            `${ JSON.stringify(NOTES_MANIFEST, null, 4) }\n`,
        );

        // The secrets manifest provisioning's reader needs.
        const generated = await runKixxDev([ 'generate', projectDirectory, '--json' ]);

        assertEqual(0, generated.code, generated.stderr);

        original = await fsp.readFile(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8');
        created = await runKixxDev([ 'env', 'create', 'preview', projectDirectory, '--json' ]);
        edited = await fsp.readFile(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8');
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('adds core\'s block and the name of each resource the plugin declares (PLUG-3)', () => {
        assertEqual(0, created.code, created.stderr);

        const { name, environments } = parseJsonc(edited);
        const worker = `${ name }-preview`;

        assertEqual(JSON.stringify({
            ...JSON.parse(CLOUDFLARE_ENVIRONMENT_BLOCK.replaceAll('<worker>', worker)),
            NOTES: {
                kvNamespace: { namespaceName: `${ worker }-notes-kv-namespace` },
                database: { databaseName: `${ worker }-notes-database` },
            },
        }), JSON.stringify(environments.preview));
    });

    it('keeps every byte the file had, and leaves the environment it had alone', () => {
        assert(isInsertion(original, edited), 'cloudflare-config.jsonc keeps every byte it had');
        assertEqual(
            JSON.stringify(parseJsonc(original).environments.production),
            JSON.stringify(parseJsonc(edited).environments.production),
        );
    });

    it('lets the app\'s config reader merge the plugin\'s binding names under the names written', async () => {
        const tooling = await loadProjectTooling(projectDirectory);
        const installation = await tooling.tooling.readInstallation({
            fileSystem: tooling.createProjectFileSystem(projectDirectory),
        });

        const { env } = readConfig(parseJsonc(edited), 'preview', {
            defaults: installation.targets.cloudflare.configDefaults,
        });

        assertEqual(
            JSON.stringify({
                kvNamespace: { bindingName: 'NOTES_KV', namespaceName: 'kixx-app-preview-notes-kv-namespace' },
                database: { bindingName: 'NOTES_DB', databaseName: 'kixx-app-preview-notes-database' },
            }),
            JSON.stringify(env.NOTES),
        );
    }, TIMEOUT);

    it('leaves an environment that provisioning\'s reader accepts, with each name recorded and no id', async () => {
        const model = await readCloudflareEnvironment({
            projectDirectory,
            environment: 'preview',
            tooling: await loadProjectTooling(projectDirectory),
            // What `env create` recorded in the project's .kixx/config.json.
            config: JSON.parse(await fsp.readFile(path.join(projectDirectory, '.kixx', 'config.json'), 'utf8')),
            secrets: {},
            env: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' },
        });

        assertEqual(JSON.stringify({
            owner: 'notes',
            config: 'NOTES.kvNamespace',
            bindingName: 'NOTES_KV',
            namespaceName: 'kixx-app-preview-notes-kv-namespace',
            namespaceId: null,
        }), JSON.stringify(model.kvNamespaces.find(({ owner }) => owner === 'notes')));

        assertEqual(JSON.stringify([ {
            owner: 'notes',
            config: 'NOTES.database',
            bindingName: 'NOTES_DB',
            databaseName: 'kixx-app-preview-notes-database',
            databaseId: null,
        } ]), JSON.stringify(model.d1Databases));
    }, TIMEOUT);

    it('writes nothing when run again', async () => {
        const again = await runKixxDev([ 'env', 'create', 'preview', projectDirectory, '--json' ]);

        assertEqual(0, again.code, again.stderr);
        assertEqual(edited, await fsp.readFile(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8'));
    }, TIMEOUT);
});
