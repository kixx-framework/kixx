import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { createRestartTrigger, isPluginManifestPath } from '../../../lib/devserver/restart-trigger.js';
import { createPathClassifier } from '../../helpers/fake-path-classifier.js';


const TRIGGERS = [
    'node-server.js',
    'virtual-hosts.js',
    'app/app.js',
    'app/app.json',
    'node-config.jsonc',
    'cloudflare-config.jsonc',
    'node-registry.generated.js',
    'kixx/context/boot-application.js',
    'kixx/static-assets/static-asset-request-handler.js',
    'plugins/blog/plugin.json',
    'plugins/blog/lib/x.js',
    'app/presentation/forms/pages/form.js',
    'app/data.sql',
    'package.json',
    'deno.json',
    '.env',
    '.env.development',
    '.env.development.secrets',
    'config/.env.local',
    'app/example.env',
    'app/kixx.lock.json',
    null,
    undefined,
    '',
];

const NON_TRIGGERS = [
    'pages/index/page.html',
    'pages/index.js',
    'templates/base/default.html',
    'static-assets/site.css',
    'public/robots.txt',
    'plugins/blog/pages/posts/page.html',
    'test/app.test.js',
    'docs/notes.md',
    'README.md',
    'app/readme.md',
    'AGENTS.md',
    'kixx/agents/skills/x.md',
    '.git/HEAD',
    '.github/workflows/ci.yml',
    '.kixx/instances/a/data.db',
    'app/.cache/x.js',
    'node_modules/x/index.js',
    'app/node_modules/x.js',
    'data/kv.sqlite',
    'tmp/scratch.js',
    'kixx.lock.json',
    'example.env',
    'example.env.secrets',
    '.gitignore',
    '.DS_Store',
    'app/.app.js.swp',
];


describe('createRestartTrigger()', ({ it }) => {
    const classify = createPathClassifier([ { pagesDirectory: 'plugins/blog/pages' } ]);
    const isRestartTrigger = createRestartTrigger({ classify });

    it('restarts for code, dotenv files, and a missing path', () => {
        for (const path of TRIGGERS) {
            assertEqual(true, isRestartTrigger(path), String(path));
        }
    });

    it('does not restart for content, agent files, tests, docs, or ignored paths', () => {
        for (const path of NON_TRIGGERS) {
            assertEqual(false, isRestartTrigger(path), path);
        }
    });

    it('treats Windows separators the same as forward slashes', () => {
        assertEqual(true, isRestartTrigger('app\\app.js'));
        assertEqual(false, isRestartTrigger('pages\\x.js'));
        assertEqual(false, isRestartTrigger('plugins\\a\\node_modules\\b.js'));
    });

    it('asks the classifier with a POSIX path, and only for a path no rule decided', () => {
        const asked = [];

        const subject = createRestartTrigger({
            classify(path) {
                asked.push(path);
                return 'code';
            },
        });

        for (const path of [ '.git/HEAD', 'data/x', 'kixx.lock.json', '.env', '.gitignore', 'app\\lib\\x.js' ]) {
            subject(path);
        }

        assertEqual('app/lib/x.js', asked.join(','));
    });

    it('restarts for each class only when it is code', () => {
        for (const pathClass of [ 'content', 'agent', 'test', 'docs', 'something-new' ]) {
            assertEqual(false, createRestartTrigger({ classify: () => pathClass })('app/app.js'), pathClass);
        }

        assertEqual(true, createRestartTrigger({ classify: () => 'code' })('app/app.js'));
    });

    it('restarts, and does not throw, for a path the classifier refuses', () => {
        assertEqual(true, isRestartTrigger('app//x.js'));
        assertEqual(true, isRestartTrigger('app/'));

        const subject = createRestartTrigger({
            classify() {
                throw new Error('refused');
            },
        });

        assertEqual(true, subject('app/app.js'));
    });

    it('does not restart for a file in an ignored directory, except a dotenv file', () => {
        const subject = createRestartTrigger({
            classify: () => 'code',
            ignoredDirectories: [ 'local-data/instances/a', 'var/' ],
        });

        assertEqual(false, subject('local-data/instances/a/data/kv.json'));
        assertEqual(false, subject('local-data/instances/a/instance.json'));
        assertEqual(false, subject('var/data/key-value-store.sqlite'));
        assertEqual(true, subject('local-data/instances/a/.env'));
        assertEqual(true, subject('local-data/instances/ab/x.js'));
        assertEqual(true, subject('variables.js'));
    });
});

describe('isPluginManifestPath()', ({ it }) => {
    it('is true for a file named plugin.json at any depth', () => {
        assertEqual(true, isPluginManifestPath('kixx/plugin.json'));
        assertEqual(true, isPluginManifestPath('plugins/blog/plugin.json'));
        assertEqual(true, isPluginManifestPath('plugins\\blog\\plugin.json'));
        assertEqual(true, isPluginManifestPath('plugin.json'));
    });

    it('is false for any other path, and for a missing one', () => {
        assertEqual(false, isPluginManifestPath('app/app.json'));
        assertEqual(false, isPluginManifestPath('plugins/blog/plugin.json.bak'));
        assertEqual(false, isPluginManifestPath(''));
        assertEqual(false, isPluginManifestPath(null));
        assertEqual(false, isPluginManifestPath(undefined));
    });
});
