import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runDevServer from '../../../lib/devserver/run-dev-server.js';
import UsageError from '../../../lib/usage-error.js';
import captureOutput from '../../helpers/capture-output.js';
import { makeFakeDevTooling } from '../../helpers/fake-path-classifier.js';


describe('runDevServer()', ({ before, after, it }) => {
    let directory;

    before(async () => {
        directory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-run-dev-server-')));
        await fsp.writeFile(path.join(directory, 'node-server.js'), '');
    });

    after(async () => {
        await fsp.rm(directory, { recursive: true, force: true });
    });

    it('prefixes log lines with the label and resolves what it listened on after SIGINT', async () => {
        const subject = makeSubject();

        const pending = runDevServer(subject.args({
            projectDirectory: directory,
            port: 5000,
            environment: 'local',
            dotenv: '/instances/alpha/.env',
        }));

        await waitForListener(subject.signals);

        assertEqual(5000, subject.created[0].port);
        assertEqual('local', subject.created[0].environment);
        assertEqual('/instances/alpha/.env', subject.created[0].dotenv);
        assertEqual(directory, subject.created[0].projectDirectory);

        // The rule is built from the project's manifests, read at its real path.
        assertEqual(1, subject.tooling.calls.length);
        assertEqual(directory, subject.tooling.calls[0].fileSystem.projectDirectory);
        assertEqual(true, subject.created[0].isRestartTrigger('app/app.js'));
        assertEqual(false, subject.created[0].isRestartTrigger('pages/index/page.html'));
        assertEqual(false, subject.created[0].isRestartTrigger('plugins/blog/pages/x.html'));
        assertEqual('function', typeof subject.created[0].onRestartTrigger);
        assertMatches('[kixx-dev local] listening on http://localhost:4321', subject.output.chunks.join(''));

        subject.signals.emit('SIGINT');

        // The bound port, not the one asked for.
        const result = await pending;

        assertEqual('{"port":4321,"environment":"local"}', JSON.stringify(result));
        assertEqual(1, subject.devServer.stopCount);
        assertMatches('[kixx-dev local] stopping', subject.output.chunks.join(''));
        assertEqual(0, subject.signals.listenerCount('SIGINT'));
        assertEqual(0, subject.signals.listenerCount('SIGTERM'));
    });

    it('ignores the DATA_DIRECTORY the dotenv file names, when it is inside the project', async () => {
        const subject = makeSubject();
        const dotenv = path.join(directory, 'instances', 'a', '.env');

        await fsp.mkdir(path.dirname(dotenv), { recursive: true });
        await fsp.writeFile(dotenv, `DATA_DIRECTORY=${ path.dirname(dotenv) }\n`);

        const pending = runDevServer(subject.args({ projectDirectory: directory, port: 5000, environment: 'local', dotenv }));

        await waitForListener(subject.signals);

        assertEqual(false, subject.created[0].isRestartTrigger('instances/a/data/kv/x.json'));
        assertEqual(true, subject.created[0].isRestartTrigger('instances/a/.env'));
        assertEqual(true, subject.created[0].isRestartTrigger('instances/b/x.js'));

        subject.signals.emit('SIGINT');
        await pending;
    });

    it('resolves a relative DATA_DIRECTORY in the environment\'s dotenv file against the project', async () => {
        const subject = makeSubject();

        await fsp.writeFile(path.join(directory, '.env.development'), 'DATA_DIRECTORY=var\n');

        try {
            const pending = runDevServer(subject.args({ projectDirectory: directory, port: 5000, environment: 'development' }));

            await waitForListener(subject.signals);

            assertEqual(false, subject.created[0].isRestartTrigger('var/data/key-value-store.sqlite'));
            assertEqual(true, subject.created[0].isRestartTrigger('app/app.js'));

            subject.signals.emit('SIGINT');
            await pending;
        } finally {
            await fsp.rm(path.join(directory, '.env.development'));
        }
    });

    it('throws a UsageError with the given hint when node-server.js is missing', async () => {
        const subject = makeSubject();
        const missing = path.join(directory, 'missing-app');

        let error = null;

        try {
            await runDevServer(subject.args({ projectDirectory: missing, port: 0, environment: 'local' }));
        } catch (cause) {
            error = cause;
        }

        assert(error instanceof UsageError, 'expected a UsageError');
        assertEqual(
            `No app server found at ${ path.join(missing, 'node-server.js') }. Use the source app.`,
            error.message,
        );
        assertEqual(0, subject.created.length);
        assertEqual(0, subject.tooling.calls.length);
    });

    it('still starts, with one log line, when the manifests cannot be read', async () => {
        const subject = makeSubject({
            async readInstallation() {
                throw new Error('kixx/plugin.json is not valid JSON');
            },
        });

        const pending = runDevServer(subject.args({ projectDirectory: directory, port: 0, environment: 'development' }));

        await waitForListener(subject.signals);

        // Log lines are wrapped to the terminal's width.
        const text = subject.output.chunks.join('').replace(/\s+/g, ' ');

        assertEqual(2, text.split('could not read the project\'s manifests').length);
        assertMatches('[kixx-dev local] warning: could not read the project\'s manifests (kixx/plugin.json is not valid JSON)', text);
        assertEqual(false, subject.created[0].isRestartTrigger('pages/index/page.html'));
        assertEqual(true, subject.created[0].isRestartTrigger('plugins/blog/pages/x.html'));
        assertEqual(true, subject.created[0].isRestartTrigger('app/app.js'));

        subject.signals.emit('SIGINT');
        await pending;

        assertEqual(1, subject.devServer.stopCount);
    });
});


function makeSubject(toolingOptions) {
    const output = captureOutput();
    const tooling = makeFakeDevTooling(toolingOptions ?? {
        async readInstallation() {
            return { contentRoots: [ { plugin: 'blog', pagesDirectory: 'plugins/blog/pages' } ] };
        },
    });
    const signals = new EventEmitter();
    const created = [];

    const devServer = {
        port: 4321,
        stopCount: 0,
        async start() {},
        async stop() {
            this.stopCount += 1;
        },
    };

    const args = (overrides) => ({
        label: 'kixx-dev local',
        missingServerHint: 'Use the source app.',
        output,
        signals,
        tooling,
        createDevServer: (options) => {
            created.push(options);
            return devServer;
        },
        ...overrides,
    });

    return { output, signals, tooling, created, devServer, args };
}

async function waitForListener(signals) {
    for (let i = 0; i < 100 && signals.listenerCount('SIGINT') === 0; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
            setTimeout(resolve, 1);
        });
    }
}
