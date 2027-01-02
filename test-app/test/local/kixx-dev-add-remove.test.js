/**
 * The real `kixx-dev add` and `kixx-dev remove`, run as child processes the
 * way a developer runs them, against a copy of the built test app: take
 * its five plugins out, in the order their dependencies allow, put
 * job-queue, object-store, doc-store, and admin back from the payload
 * `kixx-dev` carries, and meet the refusals (PLUG-3, PLUG-4, QA-4).
 *
 * The built test app holds the admin, doc-store, job-queue, and object-store
 * plugins, installed as `add` installs them, and the integration-probe
 * plugin, which depends on all of them but admin and which no payload
 * carries. Nothing here starts a server or needs a deploy key.
 *
 * The steps run in order and each needs what the one before left. A step is
 * a block of its own, with at most two `kixx-dev` runs, because every block
 * gets 10 seconds.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import { copyBuild, createServerEnvironment, removeDirectory } from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

// Two `kixx-dev` runs must end inside a block's 10 seconds.
const KIXX_DEV_TIMEOUT_MS = 4500;

const LOCKFILE = 'kixx.lock.json';
const ROUTES = 'routes.generated.js';
const CLOUDFLARE_CONFIG = 'cloudflare-config.jsonc';
const ADMIN_DIRECTORY = 'plugins/admin';
const DOC_STORE_DIRECTORY = 'plugins/doc-store';
const JOB_QUEUE_DIRECTORY = 'plugins/job-queue';
const OBJECT_STORE_DIRECTORY = 'plugins/object-store';
const EDITED_FILE = `${ DOC_STORE_DIRECTORY }/plugin.js`;


describeOnTarget([ 'local' ], 'local: kixx-dev add and remove', ({ before, after, it }) => {
    const runtime = getRuntimeCommand(process);

    let projectDirectory = null;
    let childEnvironment = null;

    // The built app's own, before any step.
    let originalLockfile = null;
    let originalCloudflareConfig = null;

    let lastRun = null;
    let failedStep = null;

    before(async () => {
        projectDirectory = await copyBuild();

        // The runner's own environment, without the integration suite's
        // variables (the target's deploy key among them).
        childEnvironment = Object.fromEntries(Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
            return name !== 'KIXX_DEPLOY_KEY';
        }));

        originalLockfile = await readLockfile();
        originalCloudflareConfig = await readProjectFile(CLOUDFLARE_CONFIG);
    });

    after(async () => {
        if (projectDirectory) {
            await removeDirectory(projectDirectory);
        }
    });

    // PLUG-4: `remove` refuses while another installed plugin depends on
    // the plugin.
    step('remove refuses a plugin another plugin depends on (exit 30), and changes nothing', async () => {
        const filesBefore = await listProjectFiles();

        const dependents = { 'doc-store': 'admin,integration-probe', 'object-store': 'integration-probe' };

        for (const [ plugin, names ] of Object.entries(dependents)) {
            const refused = refusalOf(await kixxDev([ 'remove', plugin ]), 30, 'PluginInUse');

            assertEqual(plugin, refused.data?.plugin);
            assertEqual(names, [ ...refused.data?.dependents ?? [] ].sort().join(','));
        }

        assertEqual(filesBefore.join('\n'), (await listProjectFiles()).join('\n'));
        assertEqual(JSON.stringify(originalLockfile), JSON.stringify(await readLockfile()));
    });

    step('remove refuses job-queue for the same reason (exit 30)', async () => {
        const refused = refusalOf(await kixxDev([ 'remove', 'job-queue' ]), 30, 'PluginInUse');

        assertEqual('integration-probe', refused.data?.dependents?.join(','));
        assertEqual(JSON.stringify(originalLockfile), JSON.stringify(await readLockfile()));
    });

    step('remove takes out the plugin that depends on them, and lists its Durable Object class', async () => {
        const removed = dataOf(await kixxDev([ 'remove', 'integration-probe' ]));

        assertEqual('integration-probe', removed.plugin);
        assertEqual(false, removed.forced);
        assertEqual(
            'IntegrationProbeSqlStore',
            removed.remains.cloudflare.durableObjects.map(({ className }) => className).join(','),
        );
        assert(
            removed.warnings.some((warning) => warning.includes('IntegrationProbeSqlStore') && warning.includes('100402')),
            'no warning says Cloudflare keeps the class',
        );

        assertFalsy(await exists('plugins/integration-probe'), 'plugins/integration-probe is still there');
        assertEqual('admin,doc-store,job-queue,object-store', Object.keys((await readLockfile()).plugins).sort().join(','));
    });

    // CF-2: the entry destroys the class's data, so `remove` prints it and
    // writes nothing.
    step('remove takes out job-queue, prints the entry that retires its Durable Object class, and leaves the config alone (PLUG-4, CF-2)', async () => {
        const removed = dataOf(await kixxDev([ 'remove', 'job-queue' ]));

        assertEqual(0, removed.remains.config.length);
        assertEqual('JobQueueStore', removed.remains.cloudflare.durableObjects.map(({ className }) => className).join(','));

        const steps = removed.nextSteps.filter((text) => text.includes('deletedDurableObjects'));

        assertEqual(1, steps.length);
        assert(steps[0].endsWith('\n    "deletedDurableObjects": [ "JobQueueStore" ]'), `the entry is not on a line of its own: ${ steps[0] }`);
        assert(steps[0].includes('production'), 'the step does not name the environment');

        assertFalsy(await exists(JOB_QUEUE_DIRECTORY), 'plugins/job-queue is still there');
        assertEqual(originalCloudflareConfig, await readProjectFile(CLOUDFLARE_CONFIG));
        assertFalsy((await readProjectFile(ROUTES)).includes(JOB_QUEUE_DIRECTORY), 'the jobs routes are still there');
        assertEqual('admin,doc-store,object-store', Object.keys((await readLockfile()).plugins).sort().join(','));
    });

    step('remove takes out admin with its routes, and lists the two secrets it leaves (PLUG-4)', async () => {
        const removed = dataOf(await kixxDev([ 'remove', 'admin' ]));

        assertEqual('ADMIN_BOOTSTRAP_TOKEN,CSRF_TOKEN_SIGNING_SECRET', [ ...removed.remains.secrets ].sort().join(','));

        assertFalsy(await exists(ADMIN_DIRECTORY), 'plugins/admin is still there');
        assertFalsy((await readProjectFile(ROUTES)).includes(ADMIN_DIRECTORY), 'the admin routes are still there');
        assertEqual('doc-store,object-store', Object.keys((await readLockfile()).plugins).sort().join(','));
    });

    // PLUG-4: it removes the plugin's files, regenerates, and reports what
    // config, data, and Cloudflare resources remain.
    step('remove takes out doc-store, and lists the config section and the database it leaves (PLUG-4)', async () => {
        const removed = dataOf(await kixxDev([ 'remove', 'doc-store' ]));

        assertEqual(
            `${ CLOUDFLARE_CONFIG } production DOCUMENT_STORE`,
            removed.remains.config.map(({ file, environment, key }) => `${ file } ${ environment } ${ key }`).join(', '),
        );
        assertEqual(
            'production kixx-test-app-document-store',
            removed.remains.cloudflare.d1Databases
                .map(({ environment, databaseName }) => `${ environment } ${ databaseName }`)
                .join(', '),
        );

        assertFalsy(await exists(DOC_STORE_DIRECTORY), 'plugins/doc-store is still there');

        const lockfile = await readLockfile();

        assertEqual('object-store', Object.keys(lockfile.plugins).join(','));
        assertEqual(0, listPluginDigests(lockfile, 'doc-store').length);

        // It edits no config file.
        assertEqual(originalCloudflareConfig, await readProjectFile(CLOUDFLARE_CONFIG));

        // object-store stays, without the part of it that needs doc-store.
        const routes = await readProjectFile(ROUTES);

        assert(routes.includes(`${ OBJECT_STORE_DIRECTORY }/media-routes.js`), 'the media routes are gone');
        assertFalsy(routes.includes(`${ OBJECT_STORE_DIRECTORY }/files-routes.js`), 'the Files routes are still there');
    });

    // PLUG-4, CF-1: it says which bucket every environment shares.
    step('remove takes out object-store, and lists the buckets it leaves (PLUG-4, CF-1)', async () => {
        const removed = dataOf(await kixxDev([ 'remove', 'object-store' ]));

        assertEqual(
            `${ CLOUDFLARE_CONFIG } production OBJECT_STORE`,
            removed.remains.config.map(({ file, environment, key }) => `${ file } ${ environment } ${ key }`).join(', '),
        );
        assertEqual(
            'production kixx-test-app-files false, production kixx-test-app-media true',
            removed.remains.cloudflare.r2Buckets
                .map(({ environment, bucketName, shared }) => `${ environment } ${ bucketName } ${ shared }`)
                .sort()
                .join(', '),
        );

        assertFalsy(await exists('plugins'), 'plugins/ is still there');

        const lockfile = await readLockfile();

        assertEqual('{}', JSON.stringify(lockfile.plugins));
        assertEqual('', Object.keys(lockfile.files).filter((name) => name.startsWith('plugins/')).join(','));
        assertEqual(originalCloudflareConfig, await readProjectFile(CLOUDFLARE_CONFIG));
    });

    // PLUG-3: `add` installs a plugin from the payload `kixx-dev` carries.
    step('add installs job-queue again, with the files the build had (PLUG-3)', async () => {
        const added = dataOf(await kixxDev([ 'add', 'job-queue' ]));

        assertEqual('job-queue installed', added.plugins.map(({ name, action }) => `${ name } ${ action }`).join(', '));
        assertEqual('JobQueueStore', added.cloudflare.durableObjects.map(({ className }) => className).join(','));

        assertEqual(
            JSON.stringify(listPluginDigests(originalLockfile, 'job-queue')),
            JSON.stringify(listPluginDigests(await readLockfile(), 'job-queue')),
        );
        assertEqual(originalCloudflareConfig, await readProjectFile(CLOUDFLARE_CONFIG));
        assert((await readProjectFile(ROUTES)).includes(`${ JOB_QUEUE_DIRECTORY }/routes.js`), 'the jobs routes did not come back');
    });

    step('add installs object-store and doc-store again, with the files the build had (PLUG-3)', async () => {
        for (const plugin of [ 'object-store', 'doc-store' ]) {
            const added = dataOf(await kixxDev([ 'add', plugin ]));

            assertEqual(
                `${ plugin } installed`,
                added.plugins.map(({ name, action }) => `${ name } ${ action }`).join(', '),
            );

            // The names of its resources were already there, so nothing was
            // written.
            assertEqual(0, added.config.length);
        }

        const lockfile = await readLockfile();

        for (const plugin of [ 'object-store', 'doc-store' ]) {
            assertEqual(
                JSON.stringify(listPluginDigests(originalLockfile, plugin)),
                JSON.stringify(listPluginDigests(lockfile, plugin)),
            );
            assertEqual(originalLockfile.plugins[plugin].version, lockfile.plugins[plugin]?.version);
        }

        assertEqual(originalCloudflareConfig, await readProjectFile(CLOUDFLARE_CONFIG));

        assert(
            (await readProjectFile(ROUTES)).includes(`${ OBJECT_STORE_DIRECTORY }/files-routes.js`),
            'the Files routes did not come back with doc-store',
        );
    });

    step('add again changes nothing', async () => {
        const lockfileBefore = JSON.stringify(await readLockfile());
        const added = dataOf(await kixxDev([ 'add', 'doc-store' ]));

        assertEqual(
            'doc-store unchanged',
            added.plugins.map(({ name, action }) => `${ name } ${ action }`).join(', '),
        );
        assertEqual('', added.files.filter(({ action }) => action !== 'unchanged').map((file) => file.path).join(','));
        assertEqual(lockfileBefore, JSON.stringify(await readLockfile()));
    });

    step('remove refuses a plugin with an edited file (exit 31), and takes it out with --force', async () => {
        await fsp.appendFile(path.join(projectDirectory, EDITED_FILE), '\n// Edited by the integration suite.\n');

        const refused = refusalOf(await kixxDev([ 'remove', 'doc-store' ]), 31, 'PluginFilesEdited');

        assertEqual(EDITED_FILE, refused.data?.changed?.join(','));
        assertEqual('', [ ...refused.data.missing, ...refused.data.added ].join(','));
        assert(await exists(EDITED_FILE), 'the edited file is gone');

        const removed = dataOf(await kixxDev([ 'remove', 'doc-store', '--force' ]));

        assertEqual(true, removed.forced);
        assertFalsy(await exists(DOC_STORE_DIRECTORY), 'plugins/doc-store is still there');
    });

    // The project has no doc-store: the step before took it out.
    step('add installs admin with doc-store, which it depends on, and lists its two secrets (PLUG-3, SEC-2)', async () => {
        const added = dataOf(await kixxDev([ 'add', 'admin' ]));

        assertEqual(
            'admin installed,doc-store installed',
            added.plugins.map(({ name, action }) => `${ name } ${ action }`).sort().join(','),
        );
        assertEqual(
            'ADMIN_BOOTSTRAP_TOKEN false,CSRF_TOKEN_SIGNING_SECRET outsideDevelopment',
            added.secrets
                .filter(({ owner }) => owner === 'admin')
                .map(({ name, required }) => `${ name } ${ required }`)
                .sort()
                .join(','),
        );

        const lockfile = await readLockfile();

        for (const plugin of [ 'admin', 'doc-store' ]) {
            assertEqual(
                JSON.stringify(listPluginDigests(originalLockfile, plugin)),
                JSON.stringify(listPluginDigests(lockfile, plugin)),
            );
        }

        assert((await readProjectFile(ROUTES)).includes(`${ ADMIN_DIRECTORY }/routes/panel-shell.js`), 'the panel did not come back');
    });

    step('remove refuses doc-store while admin is installed (exit 30)', async () => {
        const refused = refusalOf(await kixxDev([ 'remove', 'doc-store' ]), 30, 'PluginInUse');

        assertEqual('admin', refused.data?.dependents?.join(','));
        assert(await exists(DOC_STORE_DIRECTORY), 'plugins/doc-store is gone');
    });

    step('add refuses a plugin kixx-dev does not carry (exit 2)', async () => {
        const refused = refusalOf(await kixxDev([ 'add', 'integration-probe' ]), 2, 'UsageError');

        assert(refused.error.message.includes('integration-probe'), 'the message does not name the plugin');
        assertFalsy(await exists('plugins/integration-probe'), 'something was written to plugins/');
    });

    // A step, as a test of its own. One that fails stops the ones after it,
    // and its error shows the step's last `kixx-dev` run.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            lastRun = null;

            try {
                await fn();
            } catch (error) {
                failedStep = name;

                throw lastRun ? describeFailure(error, lastRun) : error;
            }
        });
    }

    // Runs `kixx-dev <args> --json <project>`.
    async function kixxDev(args) {
        let result = null;
        let failure = null;

        try {
            result = await runCommand({
                command: runtime.command,
                args: [ ...runtime.args, KIXX_DEV, ...args, '--json', projectDirectory ],
                cwd: projectDirectory,
                env: childEnvironment,
                timeout: KIXX_DEV_TIMEOUT_MS,
            });
        } catch (error) {
            failure = error;
        }

        // A run that was killed at its timeout: what it wrote says how far it
        // got. The new error has no cause, because the runner prints a cause
        // with its output as it is.
        if (failure) {
            throw new Error([
                failure.message,
                `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
            ].join('\n'));
        }

        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeFailure() shows what it wrote.
        }

        lastRun = { args, envelope, ...result };

        return lastRun;
    }

    async function readProjectFile(name) {
        return await fsp.readFile(path.join(projectDirectory, name), 'utf8');
    }

    async function readLockfile() {
        return JSON.parse(await readProjectFile(LOCKFILE));
    }

    async function exists(name) {
        try {
            await fsp.stat(path.join(projectDirectory, name));
            return true;
        } catch (error) {
            if (error.code === 'ENOENT') {
                return false;
            }

            throw error;
        }
    }

    // Every file of the project, as paths from its root.
    async function listProjectFiles() {
        return (await listFiles(projectDirectory)).map((name) => path.relative(projectDirectory, name)).sort();
    }
});


async function listFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true });

    const lists = await Promise.all(entries.map((entry) => {
        const name = path.join(directory, entry.name);

        return entry.isDirectory() ? listFiles(name) : [ name ];
    }));

    return lists.flat();
}


// A plugin's files and their digests, as a lockfile records them.
function listPluginDigests(lockfile, plugin) {
    return Object.entries(lockfile.files)
        .filter(([ name ]) => name.startsWith(`plugins/${ plugin }/`))
        .sort(([ a ], [ b ]) => (a < b ? -1 : 1));
}

function describeFailure(error, { args, exitCode, stdout, stderr }) {
    const described = new Error([
        error.message,
        '',
        'The step\'s last kixx-dev run:',
        `kixx-dev ${ args.join(' ') }`,
        `exit code: ${ exitCode }`,
        `stdout: ${ stdout.trim() || '(nothing)' }`,
        `stderr: ${ stderr.trim() || '(nothing)' }`,
    ].join('\n'));

    described.name = error.name;

    return described;
}

// The data of a run that succeeded.
function dataOf(run) {
    assertEqual(0, run.exitCode, 'the exit code');
    assertEqual(true, run.envelope?.ok, 'the envelope\'s "ok"');
    assert(run.envelope.data, 'the envelope has no data');

    return run.envelope.data;
}

// The envelope of a run that was refused.
function refusalOf(run, exitCode, errorCode) {
    assertEqual(exitCode, run.exitCode, 'the exit code');
    assertEqual(false, run.envelope?.ok, 'the envelope\'s "ok"');
    assertEqual(errorCode, run.envelope.error?.code, 'the envelope\'s error code');
    assertEqual(exitCode, run.envelope.error?.exitCode, 'the envelope\'s exit code');

    return run.envelope;
}
