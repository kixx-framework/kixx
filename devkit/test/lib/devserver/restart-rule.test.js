import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { createRestartRule, loadPathClassifier } from '../../../lib/devserver/restart-rule.js';
import { makeFakeDevTooling } from '../../helpers/fake-path-classifier.js';


const BLOG_ROOTS = [ { plugin: 'blog', pagesDirectory: 'plugins/blog/pages' } ];
const BLOG_PAGE = 'plugins/blog/pages/posts/page.html';


describe('loadPathClassifier()', ({ it }) => {
    it('reads the manifests through the project\'s file system and classifies with their content roots', async () => {
        const tooling = makeFakeDevTooling({
            async readInstallation() {
                return { contentRoots: BLOG_ROOTS };
            },
        });

        const classify = await loadPathClassifier({ projectDirectory: '/project', tooling });

        assertEqual(1, tooling.calls.length);
        assertEqual('/project', tooling.calls[0].fileSystem.projectDirectory);
        assertEqual('content', classify(BLOG_PAGE));
        assertEqual('code', classify('plugins/blog/lib/x.js'));
    });
});

describe('createRestartRule()', ({ it }) => {
    it('builds the rule from the project\'s content roots and logs nothing', async () => {
        const logs = [];

        const tooling = makeFakeDevTooling({
            async readInstallation() {
                return { contentRoots: BLOG_ROOTS };
            },
        });

        const rule = await createRestartRule({ projectDirectory: '/project', tooling, log: (line) => logs.push(line) });

        assertEqual(false, rule.isRestartTrigger(BLOG_PAGE));
        assertEqual(true, rule.isRestartTrigger('plugins/blog/lib/x.js'));
        assertEqual(false, rule.isRestartTrigger('pages/index/page.html'));
        assertEqual(0, logs.length);
    });

    it('logs one line and uses no plugin content roots when the manifests cannot be read', async () => {
        const logs = [];

        const tooling = makeFakeDevTooling({
            async readInstallation() {
                throw new Error('plugins/blog/plugin.json is invalid:\n- name must be a string\n- version is required');
            },
        });

        const rule = await createRestartRule({ projectDirectory: '/project', tooling, log: (line) => logs.push(line) });

        assertEqual(1, logs.length);
        assertMatches('could not read the project\'s manifests (plugins/blog/plugin.json is invalid:)', logs[0]);
        assert(!logs[0].includes('\n'), 'one line');

        // The project's own content directories are content either way.
        assertEqual(false, rule.isRestartTrigger('pages/index/page.html'));
        assertEqual(false, rule.isRestartTrigger('templates/base/default.html'));
        assertEqual(false, rule.isRestartTrigger('static-assets/site.css'));
        assertEqual(false, rule.isRestartTrigger('public/robots.txt'));

        // An extra restart, never a missed one.
        assertEqual(true, rule.isRestartTrigger(BLOG_PAGE));
        assertEqual(true, rule.isRestartTrigger('app/app.js'));
    });

    it('reads the content roots again after a plugin manifest changed, and not for another file', async () => {
        let contentRoots = [];

        const tooling = makeFakeDevTooling({
            async readInstallation() {
                return { contentRoots };
            },
        });

        const rule = await createRestartRule({ projectDirectory: '/project', tooling, log() {} });

        assertEqual(true, rule.isRestartTrigger(BLOG_PAGE));

        await rule.onRestartTrigger('app/app.js');
        assertEqual(1, tooling.calls.length);

        contentRoots = BLOG_ROOTS;

        const reloading = rule.onRestartTrigger('plugins/blog/plugin.json');

        // Judged by the classifier in hand while the manifests are read.
        assertEqual(true, rule.isRestartTrigger('plugins/blog/plugin.json'));
        assertEqual(true, rule.isRestartTrigger(BLOG_PAGE));

        await reloading;

        assertEqual(2, tooling.calls.length);
        assertEqual(false, rule.isRestartTrigger(BLOG_PAGE));
    });

    it('reads once more when a manifest changes during a read, however many events arrive', async () => {
        let contentRoots = [];

        const tooling = makeFakeDevTooling({
            async readInstallation() {
                const current = contentRoots;
                await Promise.resolve();
                return { contentRoots: current };
            },
        });

        const rule = await createRestartRule({ projectDirectory: '/project', tooling, log() {} });

        const first = rule.onRestartTrigger('plugins/blog/plugin.json');

        contentRoots = BLOG_ROOTS;

        const second = rule.onRestartTrigger('plugins/blog/plugin.json');
        const third = rule.onRestartTrigger('plugins/blog/plugin.json');

        await Promise.all([ first, second, third ]);

        assertEqual(3, tooling.calls.length);
        assertEqual(false, rule.isRestartTrigger(BLOG_PAGE));

        await rule.onRestartTrigger('kixx/plugin.json');
        assertEqual(4, tooling.calls.length);
    });

    it('logs one line and keeps the previous rule when the re-read fails', async () => {
        const logs = [];
        let isBroken = false;

        const tooling = makeFakeDevTooling({
            async readInstallation() {
                if (isBroken) {
                    throw new Error('plugins/blog/plugin.json is not valid JSON');
                }

                return { contentRoots: BLOG_ROOTS };
            },
        });

        const rule = await createRestartRule({ projectDirectory: '/project', tooling, log: (line) => logs.push(line) });

        isBroken = true;
        await rule.onRestartTrigger('plugins/blog/plugin.json');

        assertEqual(1, logs.length);
        assertMatches('plugins/blog/plugin.json is not valid JSON', logs[0]);
        assertMatches('keeping the previous restart rule', logs[0]);
        assertEqual(false, rule.isRestartTrigger(BLOG_PAGE));

        isBroken = false;
        await rule.onRestartTrigger('plugins/blog/plugin.json');

        assertEqual(1, logs.length);
    });

    it('keeps reading after a loader that threw synchronously', async () => {
        const logs = [];
        let loads = 0;

        const tooling = makeFakeDevTooling({});

        function loadClassifier() {
            loads += 1;

            if (loads === 2) {
                throw new Error('thrown synchronously');
            }

            return Promise.resolve(() => 'code');
        }

        const rule = await createRestartRule({
            projectDirectory: '/project',
            tooling,
            log: (line) => logs.push(line),
            loadClassifier,
        });

        await rule.onRestartTrigger('plugins/blog/plugin.json');
        assertEqual(2, loads);
        assertMatches('thrown synchronously', logs[0]);

        await rule.onRestartTrigger('plugins/blog/plugin.json');
        assertEqual(3, loads);
    });
});
