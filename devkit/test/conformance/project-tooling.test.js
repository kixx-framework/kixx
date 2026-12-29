import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, isFunction } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import runCli from '../../lib/run-cli.js';
import loadProjectTooling, { REQUIRED_TOOLING_EXPORTS } from '../../lib/project/load-project-tooling.js';
import { OLDEST_SUPPORTED_PROJECT_VERSION, checkProjectVersion } from '../../lib/project/project-version.js';
import { loadCloudflareConfig } from '../../lib/cloudflare-config-loader.js';
import { readSecretsManifest } from '../../lib/read-secrets-manifest.js';
import { readCloudflareEnvironment } from '../../lib/cloudflare/cloudflare-environment.js';
import { buildWorkerUpload } from '../../lib/cloudflare/worker-upload.js';
import defaultFileSystem from '../../lib/file-system.js';
import { createRestartRule } from '../../lib/devserver/restart-rule.js';
import runDevServer from '../../lib/devserver/run-dev-server.js';
import captureOutput from '../helpers/capture-output.js';
import { GENERATED_FILE_NAMES, buildProject, readGeneratedFiles, removeProject } from './built-project.js';
import denoManifest from '../../deno.json' with { type: 'json' };
import coreManifest from '../../../kixx/plugin.json' with { type: 'json' };
import { isValidBuildId } from '../../../kixx/utils/build-id.js';


// Copying the skeleton and core, and importing core, takes longer than the
// 1000ms default on a busy machine.
const TIMEOUT = { timeout: 20000 };

// Every export of the project's kixx/tooling/mod.js that devkit code calls,
// by the module that calls it. Add to it with the call.
const TOOLING_EXPORTS_CALLED = [
    'writeProjectFiles', // commands/generate.js
    'parseSecretsManifest', // commands/local/create.js
    'compileProjectContent', // lib/content/check-content.js
    'describeVirtualHosts', // commands/routes.js
    'readInstallation', // lib/devserver/restart-rule.js
    'listPluginContentRoots', // lib/devserver/restart-rule.js
    'createPathClassifier', // lib/devserver/restart-rule.js
    'parseJsonc', // lib/environments/create-environment.js
    'serializeContentObject', // lib/publishing/run-publish.js
    'parseGitLsTree', // lib/publishing/commit-fingerprint.js
    'computeCodeFingerprint', // lib/publishing/commit-fingerprint.js
    'isValidGitObjectId', // lib/publishing/run-publish.js
    'renderProjectFiles', // lib/plugins/add-plugin.js, lib/plugins/remove-plugin.js
];

// The functions 7.0.0-alpha.2's kixx/tooling/mod.js exported. This list is
// history: it never grows. Projects scaffolded from that version have no
// way to take a new core export until `kixx-dev upgrade` exists, so a
// command may require only what is listed here.
const ALPHA_2_TOOLING_EXPORTS = [
    'validatePluginManifest',
    'validateAppManifest',
    'resolveInstallation',
    'renderRegistryFiles',
    'readInstallation',
    'renderProjectFiles',
    'writeProjectFiles',
    'listPluginContentRoots',
    'compileProjectContent',
    'parseJsonc',
    'parseSecretsManifest',
    'compileContent',
    'serializeContentObject',
    'describeVirtualHosts',
    'classifyPath',
    'createPathClassifier',
    'computeCodeFingerprint',
    'isValidCodeFingerprint',
    'isValidGitObjectId',
    'parseGitLsTree',
];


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


// Apart from the suite below, so it runs when the loader refuses the project.
describe('the tooling exports the devkit requires', ({ it }) => {

    it('are all exports of 7.0.0-alpha.2', () => {
        for (const name of REQUIRED_TOOLING_EXPORTS) {
            assert(ALPHA_2_TOOLING_EXPORTS.includes(name), `${ name }() was not exported by 7.0.0-alpha.2`);
        }
    });
});


// The devkit against this repository's core, as a project has it: a real
// project built from the skeleton, whose own kixx/ is loaded at run time.
describe('project tooling conformance with core', ({ before, after, it }) => {
    let projectDirectory;
    let loaded;

    before(async () => {
        projectDirectory = await buildProject();
        loaded = await loadProjectTooling(projectDirectory);
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('supports the version of this repository\'s core', () => {
        const { isNewerThanCli } = checkProjectVersion({
            projectVersion: coreManifest.version,
            cliVersion: denoManifest.version,
        });

        assertEqual(false, isNewerThanCli);
        assertEqual(OLDEST_SUPPORTED_PROJECT_VERSION, coreManifest.version.split('-')[0]);
    });

    it('loads every export the devkit calls from the project\'s tooling', () => {
        assertEqual(TOOLING_EXPORTS_CALLED.join(','), REQUIRED_TOOLING_EXPORTS.join(','));

        for (const name of TOOLING_EXPORTS_CALLED) {
            assert(isFunction(loaded.tooling[name]), `kixx/tooling/mod.js exports ${ name }()`);
        }

        assert(isFunction(loaded.createProjectFileSystem), 'createProjectFileSystem()');
        assert(isFunction(loaded.createFileSystemContentSource), 'createFileSystemContentSource()');
    });

    it('reads the skeleton\'s cloudflare-config.jsonc with the project\'s parser', async () => {
        const text = await fsp.readFile(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8');

        // The file is JSONC: JSON.parse() alone cannot read it.
        assert(/^\s*\/\//m.test(text), 'the skeleton\'s file has a comment');

        const config = await loadCloudflareConfig(projectDirectory, { parseJsonc: loaded.tooling.parseJsonc });

        assert(Object.keys(config.environments).length > 0, 'it has environments');
    });

    it('turns the real parser\'s error into a usage error without the text of the line', async () => {
        const pasted = 'sk-live-0123456789abcdef';

        const fileSystem = {
            async readFile() {
                return `A_SECRET=\n${ pasted }\n`;
            },
        };

        let error = null;

        try {
            await readSecretsManifest({
                projectDirectory,
                fileSystem,
                parseSecretsManifest: loaded.tooling.parseSecretsManifest,
            });
        } catch (cause) {
            error = cause;
        }

        assertEqual('UsageError', error?.name);
        assertMatches(path.join(projectDirectory, 'example.env.secrets'), error.message);
        assertMatches('on line 2', error.message);
        assert(!error.message.includes(pasted), 'the message holds the line');
    });

    // Before generate has written the registry, below.
    it('says to run generate when the project has no generated registry', async () => {
        let error = null;

        try {
            await loaded.loadApplication();
        } catch (cause) {
            error = cause;
        }

        assertEqual('UsageError', error?.name);
        assertMatches('node-registry.generated.js', error.message);
        assertMatches('kixx-dev generate', error.message);
    });

    it('names the five files the generator writes', async () => {
        const rendered = await loaded.tooling.renderProjectFiles({
            fileSystem: loaded.createProjectFileSystem(projectDirectory),
        });

        assertEqual(GENERATED_FILE_NAMES.join(','), Array.from(rendered.keys()).join(','));
    });

    it('writes nothing and exits 2 with the generator\'s message for an invalid manifest', async () => {
        const manifestFile = path.join(projectDirectory, 'app', 'app.json');
        const original = await fsp.readFile(manifestFile, 'utf8');

        await fsp.writeFile(manifestFile, '{ "secrets": "none", "colors": [] }');

        try {
            const text = await runKixxDev([ 'generate', projectDirectory ]);
            const json = await runKixxDev([ 'generate', projectDirectory, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(2, text.code);
            assertEqual('', text.stdout);
            assertMatches('Invalid app manifest app/app.json', text.stderr);
            assert(!text.stderr.includes('Failed to run command'), 'printed as a crash');
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            // The message a person reads lists every problem, so text mode
            // needs nothing more than the message.
            assertEqual(2, envelope.error.problems.length);

            for (const problem of envelope.error.problems) {
                assert(envelope.error.message.includes(problem.message), `the message holds "${ problem.message }"`);
            }

            assertEqual(2, json.code);
            assertEqual('ValidationError', envelope.error.code);
            assertEqual(0, (await readGeneratedFiles(projectDirectory)).size);
        } finally {
            await fsp.writeFile(manifestFile, original);
        }
    }, TIMEOUT);

    it('writes the five files byte for byte as the project\'s own generator renders them', async () => {
        const { code, stdout, stderr } = await runKixxDev([ 'generate', projectDirectory ]);

        assertEqual('', stderr);
        assertEqual(0, code);
        assertEqual(
            GENERATED_FILE_NAMES.map((fileName) => `wrote ${ path.join(projectDirectory, fileName) }\n`).join(''),
            stdout,
        );

        const rendered = await loaded.tooling.renderProjectFiles({
            fileSystem: loaded.createProjectFileSystem(projectDirectory),
        });

        const written = await readGeneratedFiles(projectDirectory);

        assertEqual(5, written.size);

        for (const [ fileName, text ] of rendered) {
            assert(written.get(fileName) === text, `${ fileName } equals what renderProjectFiles() returns`);
        }
    }, TIMEOUT);

    it('finds the project from a directory inside it, and lists the files in its data', async () => {
        const { code, stdout, stderr } = await runKixxDev([ 'generate', path.join(projectDirectory, 'app'), '--json' ]);
        const envelope = JSON.parse(stdout);

        assertEqual(0, code);
        assertMatches(/^[^\n]+\n$/, stdout);
        assertEqual(true, envelope.ok);
        assertEqual('generate', envelope.command);
        assertEqual(projectDirectory, envelope.data.projectDirectory);
        assertEqual(GENERATED_FILE_NAMES.join(','), envelope.data.files.join(','));

        // The human text moved to stderr.
        assertMatches(/^wrote /, stderr);
    }, TIMEOUT);

    // After generate has written example.env.secrets, above.
    it('reads the generated example.env.secrets with the project\'s parser', async () => {
        const manifest = await readSecretsManifest({
            projectDirectory,
            parseSecretsManifest: loaded.tooling.parseSecretsManifest,
        });

        // Core declares it with `# @required-outside-development`.
        assert(manifest.requiredOutsideDevelopment.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH');
        assert(!manifest.required.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH is in required');
        assert(Array.isArray(manifest.optional), 'optional');
    });

    // A local instance runs with ENVIRONMENT=local, which is outside
    // development, so it needs a value for DEPLOY_KEY_HASH.
    it('creates a local instance with a secret for every name the project requires', async () => {
        const target = path.join(projectDirectory, 'tmp-local-target');
        const { code, stdout, stderr } = await runKixxDev([
            'local', 'create', 'alpha', projectDirectory, '--target', target, '--port', '4999', '--json',
        ]);

        assertEqual(0, code, stderr);

        const { data } = JSON.parse(stdout);

        assertEqual('name,port,buildId,directory', Object.keys(data).join(','));

        const dotenv = await fsp.readFile(path.join(data.directory, '.env.secrets'), 'utf8');

        assertMatches(/^DEPLOY_KEY_HASH=[0-9a-f]{64}$/m, dotenv);

        for (const line of dotenv.split('\n').filter((entry) => entry.includes('='))) {
            const value = line.slice(line.indexOf('=') + 1);

            assert(!stdout.includes(value), 'a secret value is in the data');
            assert(!stderr.includes(value), 'a secret value was printed');
        }

        await fsp.rm(target, { recursive: true, force: true });
    }, TIMEOUT);

    // After generate has written routes.generated.js, which the skeleton's
    // virtual-hosts.js imports.
    it('loads the project\'s virtual hosts, which the project\'s tooling describes', async () => {
        const virtualHosts = await loaded.loadVirtualHosts();

        assert(Array.isArray(virtualHosts), 'an Array');
        assert(virtualHosts.length > 0, 'at least one virtual host');

        const description = loaded.tooling.describeVirtualHosts(virtualHosts);

        assertEqual(virtualHosts.length, description.length);
        assert(description[0].routes.length > 0, 'the first host has routes');
        assertEqual(JSON.stringify(description), JSON.stringify(JSON.parse(JSON.stringify(description))));
    }, TIMEOUT);

    it('loads the project\'s registry, its app, and core\'s build step', async () => {
        const application = await loaded.loadApplication();

        assertEqual('registry,app,buildNodeApplication', Object.keys(application).join(','));
        assert(Object.isFrozen(application), 'frozen');
        assert(isFunction(application.registry.LoggerWriter), 'the registry exports LoggerWriter');
        assert(application.registry.plugins instanceof Map, 'the registry exports plugins');
        assertEqual('[object Module]', Object.prototype.toString.call(application.app));
        assert(isFunction(application.buildNodeApplication), 'buildNodeApplication()');
    }, TIMEOUT);

    // What a key and its hash must be is for core's own tests to prove.
    it('makes a deploy key and its hash with the project\'s own Kixx', async () => {
        const { code, stdout } = await runKixxDev([ 'deploy-key', 'generate', projectDirectory, '--json' ]);
        const { ok, data } = JSON.parse(stdout);

        assertEqual(0, code);
        assertEqual(true, ok);
        assertEqual('key,hash', Object.keys(data).join(','));
        assert(typeof data.key === 'string' && data.key.length > 0, 'a key');
        assertMatches(/^[0-9a-f]{64}$/, data.hash);
    }, TIMEOUT);

    // Both modules, with these exports, are also in 7.0.0-alpha.2 (checked at
    // the v7.0.0-alpha.2 tag when the loaders were added; a test can't read
    // the tag).
    it('loads core\'s config reader and secret name comparison', async () => {
        const { readConfig } = await loaded.loadConfigReader();
        const { compareSecretNames } = await loaded.loadSecretNames();

        const config = readConfig({ environments: { production: { A: 1 } } }, 'production', { defaults: { B: 2 } });
        const comparison = compareSecretNames({
            manifest: { required: [ 'A' ], optional: [], requiredOutsideDevelopment: [ 'B' ] },
            liveNames: [ 'A', 'C' ],
            environment: 'production',
        });

        assertEqual('{"B":2,"A":1}', JSON.stringify(config.env));
        assertEqual('B', comparison.missing.join(','));
        assertEqual('C', comparison.extra.join(','));
    }, TIMEOUT);

    // After generate has written example.env.secrets, above. The skeleton's
    // names are filled in as `new` fills them, without editing the project.
    it('reads the skeleton\'s production environment for Cloudflare with the project\'s own Kixx', async () => {
        const configFilepath = path.join(projectDirectory, 'cloudflare-config.jsonc');
        const fileSystem = {
            ...defaultFileSystem,
            async readFile(filepath) {
                const text = await defaultFileSystem.readFile(filepath);

                if (filepath !== configFilepath) {
                    return text;
                }

                return text
                    .replace('replace-with-worker-name', 'my-site')
                    .replace('replace-with-key-value-namespace-name', 'my-site-key-value-store')
                    .replace('replace-with-content-namespace-name', 'my-site-content-store');
            },
        };

        const model = await readCloudflareEnvironment({
            projectDirectory,
            environment: 'production',
            tooling: loaded,
            config: {},
            secrets: {},
            env: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' },
            fileSystem,
        });

        assertEqual('my-site', model.workerName);
        assertEqual(null, model.credentials.recordedAccountId);
        assertEqual(
            'KEY_VALUE_STORE:my-site-key-value-store,CA_STORE_KV_STORE:my-site-content-store',
            model.kvNamespaces.map(({ bindingName, namespaceName }) => `${ bindingName }:${ namespaceName }`).join(','),
        );
        assertEqual(null, model.kvNamespaces[0].namespaceId);
        assertEqual('ContentAddressableIndexStore:CA_STORE_DURABLE_OBJECT', model.durableObjects.map(({ className, bindingName }) => `${ className }:${ bindingName }`).join(','));
        assert(model.secretsManifest.requiredOutsideDevelopment.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH');
    }, TIMEOUT);

    // The model is the project's own: core's manifest, defaults, and secrets
    // template. The ids are filled in as provisioning records them.
    it('builds the Worker upload of a project with no plugins from the project\'s own Kixx', async () => {
        const configFilepath = path.join(projectDirectory, 'cloudflare-config.jsonc');
        const fileSystem = {
            ...defaultFileSystem,
            async readFile(filepath) {
                const text = await defaultFileSystem.readFile(filepath);

                if (filepath !== configFilepath) {
                    return text;
                }

                return text
                    .replace('replace-with-worker-name', 'my-site')
                    .replace('replace-with-key-value-namespace-name', 'my-site-key-value-store')
                    .replace('replace-with-content-namespace-name', 'my-site-content-store')
                    .replace('replace-with-key-value-namespace-id', 'kv-key-value-id')
                    .replace('replace-with-content-namespace-id', 'kv-content-id');
            },
        };

        const model = await readCloudflareEnvironment({
            projectDirectory,
            environment: 'production',
            tooling: loaded,
            config: {},
            secrets: {},
            env: { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' },
            fileSystem,
        });

        const secretNames = [ ...model.secretsManifest.requiredOutsideDevelopment, 'UNDECLARED' ];

        const { metadata, modules, summary } = buildWorkerUpload({
            model,
            buildId: 'build-1',
            commit: '0123456789abcdef0123456789abcdef01234567',
            envars: {},
            packaged: { mainModule: 'cloudflare-server.js', modules: [ { name: 'cloudflare-server.js', content: 'export default {};' } ] },
            secretNames,
        });

        const names = metadata.bindings.map(({ name }) => name);
        const ofType = (type) => metadata.bindings.filter((binding) => binding.type === type).map(({ name }) => name);

        assertEqual('cloudflare-server.js', metadata.main_module);
        assertMatches(/^\d{4}-\d{2}-\d{2}$/, metadata.compatibility_date);
        assertEqual('ContentAddressableIndexStore', Object.keys(metadata.exports).join(','));
        assertEqual('durable-object', metadata.exports.ContentAddressableIndexStore.type);
        assertEqual('CA_STORE_KV_STORE,KEY_VALUE_STORE', ofType('kv_namespace').join(','));
        assertEqual('CA_STORE_DURABLE_OBJECT', ofType('durable_object_namespace').join(','));
        assertEqual('BRANCH,BUILD_ID,ENVIRONMENT', ofType('plain_text').join(','));
        assertEqual([ ...secretNames ].sort().join(','), ofType('inherit').join(','));
        assert(ofType('inherit').includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH');
        assertEqual(0, ofType('secret_text').length);
        assertEqual([ ...names ].sort().join(','), names.join(','));
        assertEqual(names.length, new Set(names).size);

        for (const key of [ 'keep_bindings', 'migrations', 'tags' ]) {
            assertEqual(false, Object.hasOwn(metadata, key), key);
        }

        assertEqual('application/javascript+module', modules[0].contentType);
        assertEqual('ContentAddressableIndexStore', summary.durableObjectClasses.join(','));
    }, TIMEOUT);

    // The rule is core's: the server checks its own BUILD_ID with it at boot.
    // The project needn't be a git repository, because this check comes first.
    it('checks a --build-id with the project\'s own Kixx, before the settings are read', async () => {
        const refused = [ '2026-12-02T10:00:00Z', 'a/b', '.a', 'a b' ];
        const accepted = [ 'build-1', 'v7.0.0_rc.1' ];

        for (const buildId of [ ...refused, ...accepted ]) {
            // eslint-disable-next-line no-await-in-loop
            const { code, stdout } = await runKixxDev([ 'publish', '-e', 'production', '--build-id', buildId, projectDirectory, '--json' ]);
            const { error } = JSON.parse(stdout);

            assertEqual(accepted.includes(buildId), isValidBuildId(buildId), `core's answer for ${ buildId }`);
            assertEqual(2, code, buildId);
            assertEqual('UsageError', error.code, buildId);

            if (isValidBuildId(buildId)) {
                // The id passed, so the command went on to the settings,
                // and this project records no site origin.
                assertMatches('No site origin is recorded for the "production" environment', error.message);
            } else {
                assertMatches('--build-id', error.message);
                assertMatches(JSON.stringify(buildId), error.message);
                assertMatches('letters, digits, "_", ".", and "-"', error.message);
            }
        }
    }, TIMEOUT);

    it('replaces a generated file that was edited or deleted', async () => {
        const routesFile = path.join(projectDirectory, 'routes.generated.js');
        const expected = await fsp.readFile(routesFile, 'utf8');

        await fsp.writeFile(routesFile, '// edited\n');
        await fsp.rm(path.join(projectDirectory, 'example.env.secrets'));

        const { code } = await runKixxDev([ 'generate', projectDirectory ]);

        assertEqual(0, code);
        assertEqual(expected, await fsp.readFile(routesFile, 'utf8'));
        assertEqual(5, (await readGeneratedFiles(projectDirectory)).size);
    }, TIMEOUT);
});


// The devserver's restart rule, with the project's real classifier and the
// content roots of a real installation: core and one plugin with pages.
describe('the restart rule with the project\'s classifier', ({ before, after, it }) => {
    const RESTARTS = [
        'app/app.js',
        'app/app.json',
        'virtual-hosts.js',
        'node-config.jsonc',
        'node-registry.generated.js',
        'kixx/context/boot-application.js',
        'plugins/blog/plugin.json',
        'plugins/blog/lib/x.js',
        'package.json',
        'deno.json',
        '.env',
        '.env.development',
        '.env.development.secrets',
        'config/.env.local',
        null,
        undefined,
        '',
    ];

    const DOES_NOT_RESTART = [
        'pages/index/page.html',
        'templates/base/default.html',
        'static-assets/site.css',
        'public/robots.txt',
        'plugins/blog/pages/posts/page.html',
        'test/app.test.js',
        'docs/notes.md',
        'README.md',
        'LICENSE',
        'AGENTS.md',
        'kixx/agents/skills/x.md',
        '.git/HEAD',
        '.github/workflows/ci.yml',
        '.kixx/instances/a/data.db',
        'node_modules/x/index.js',
        'app/node_modules/x.js',
        'data/kv.sqlite',
        'tmp/scratch.js',
        'kixx.lock.json',
        'example.env',
        'example.env.secrets',
        '.gitignore',
        '.DS_Store',
    ];

    let projectDirectory;
    let loaded;
    let rule;
    let logs;

    before(async () => {
        projectDirectory = await buildProject();

        const pluginDirectory = path.join(projectDirectory, 'plugins', 'blog');

        await fsp.mkdir(path.join(pluginDirectory, 'pages'), { recursive: true });
        await fsp.writeFile(path.join(pluginDirectory, 'plugin.json'), JSON.stringify({
            name: 'blog',
            version: '1.0.0',
            core: coreManifest.version.split('-')[0],
            description: 'Test only. A plugin with pages.',
            content: { pagesDirectory: './pages' },
        }));

        loaded = await loadProjectTooling(projectDirectory);
        logs = [];
        rule = await createRestartRule({ projectDirectory, tooling: loaded, log: (line) => logs.push(line) });
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('reads the installation without a problem', () => {
        assertEqual('', logs.join('\n'));
    });

    it('restarts for code, dotenv files, and a missing path', () => {
        for (const changed of RESTARTS) {
            assertEqual(true, rule.isRestartTrigger(changed), String(changed));
        }
    });

    it('does not restart for content, agent files, tests, docs, or ignored paths', () => {
        for (const changed of DOES_NOT_RESTART) {
            assertEqual(false, rule.isRestartTrigger(changed), changed);
        }
    });

    it('judges a Windows-style path like its POSIX form', () => {
        assertEqual(true, rule.isRestartTrigger('app\\app.js'));
        assertEqual(false, rule.isRestartTrigger('pages\\index\\page.html'));
    });

    it('restarts for a path the real classifier refuses', () => {
        let refusal = null;

        try {
            loaded.tooling.createPathClassifier([])('app//x.js');
        } catch (cause) {
            refusal = cause;
        }

        assertEqual('AssertionError', refusal?.name);
        assertEqual(true, rule.isRestartTrigger('app//x.js'));
    });

    // Everything of the devserver but the server itself: the real loader's
    // bag goes in, and the rule comes out to the devserver's factory.
    it('gives the devserver the rule when run with the real tooling', async () => {
        const signals = new EventEmitter();
        const output = captureOutput();
        const created = [];

        const pending = runDevServer({
            projectDirectory,
            port: 0,
            environment: 'development',
            label: 'kixx-dev dev',
            missingServerHint: '',
            tooling: loaded,
            output,
            signals,
            createDevServer(options) {
                created.push(options);
                return { port: 4321, async start() {}, async stop() {} };
            },
        });

        for (let i = 0; i < 2000 && signals.listenerCount('SIGINT') === 0; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
                setTimeout(resolve, 1);
            });
        }

        signals.emit('SIGINT');
        await pending;

        assertEqual(true, created[0].isRestartTrigger('app/app.js'));
        assertEqual(false, created[0].isRestartTrigger('plugins/blog/pages/posts/page.html'));
        assertEqual(false, created[0].isRestartTrigger('test/app.test.js'));
        assert(!output.chunks.join('').includes('warning'), 'no warning');
    }, TIMEOUT);

    it('treats a plugin\'s content as code once its manifest stops declaring it, and keeps the rule when the manifest breaks', async () => {
        const manifestFile = path.join(projectDirectory, 'plugins', 'blog', 'plugin.json');
        const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));

        await fsp.writeFile(manifestFile, '{ not json');
        await rule.onRestartTrigger('plugins/blog/plugin.json');

        assertEqual(1, logs.length);
        assertMatches('keeping the previous restart rule', logs[0]);
        assertEqual(false, rule.isRestartTrigger('plugins/blog/pages/posts/page.html'));

        delete manifest.content;
        await fsp.writeFile(manifestFile, JSON.stringify(manifest));
        await rule.onRestartTrigger('plugins/blog/plugin.json');

        assertEqual(1, logs.length);
        assertEqual(true, rule.isRestartTrigger('plugins/blog/pages/posts/page.html'));
    }, TIMEOUT);
});
