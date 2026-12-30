/**
 * The real `kixx-dev media upload`, run as a child process the way an
 * operator runs it, against a real server of a copy of the built test app:
 * two images and an SVG in one run, then the images alone (CLI-5, DATA-3).
 *
 * The server runs the copy with production settings and a data directory of
 * its own, so its media bucket starts empty on every run.
 *
 * The steps run in order and each needs what the one before left. A step is
 * a block of its own, with at most two `kixx-dev` runs, because every block
 * gets 10 seconds.
 *
 * The deploy key is a secret. It reaches `kixx-dev` in its environment only,
 * and nothing here prints it or puts it in an assertion message.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { MEDIA_IMAGES, REFUSED_FILES, getMediaPath, isSameBytes } from '../test-helpers/media-fixtures.js';
import { runCommand } from '../test-helpers/run-command.js';
import {
    copyBuild,
    createServerEnvironment,
    makeTemporaryDirectory,
    removeDirectory,
    startLocalServer,
} from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

// Two `kixx-dev` runs must end inside a block's 10 seconds.
const KIXX_DEV_TIMEOUT_MS = 4500;

// Two images it takes and, between them, one file it refuses.
const [ JPEG, PNG ] = MEDIA_IMAGES;
const SVG = REFUSED_FILES.find(({ name }) => name === 'drawing.svg');


describeOnTarget([ 'local' ], 'local: kixx-dev media upload', ({ before, after, it }) => {
    const runtime = getRuntimeCommand(process);

    let projectDirectory = null;
    let filesDirectory = null;
    let childEnvironment = null;
    let server = null;

    let lastRun = null;
    let failedStep = null;

    before(async () => {
        projectDirectory = await copyBuild();
        server = await startLocalServer({ projectDirectory });
        filesDirectory = await makeTemporaryDirectory('uploads');

        for (const { name, bytes } of [ JPEG, SVG, PNG ]) {
            await fsp.writeFile(path.join(filesDirectory, name), bytes);
        }

        // The runner's own environment, without the integration suite's
        // variables (the target's deploy key among them).
        childEnvironment = Object.fromEntries(Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
            return name !== 'KIXX_DEPLOY_KEY';
        }));
    });

    after(async () => {
        await server?.close();

        for (const directory of [ projectDirectory, filesDirectory ]) {
            if (directory) {
                await removeDirectory(directory);
            }
        }
    });

    step('env create records the server\'s origin', async () => {
        const created = dataOf(await kixxDev([ 'env', 'create', 'production', '--origin', server.origin ]));

        assertEqual(server.origin, created.origin);
    });

    step('uploads the images, and refuses the SVG between them (exit 32)', async () => {
        const { data } = refusalOf(await kixxDev(uploadOf([ JPEG, SVG, PNG ])), 32, 'MediaRejected');

        assertEqual('production', data?.environment);
        assertEqual(server.origin, data.origin);
        assertEqual(await describeUploads([ JPEG, PNG ], true), describeResults(data.uploaded));

        assertEqual(1, data.rejected.length);

        const [ rejected ] = data.rejected;

        assertEqual(fileOf(SVG), rejected.file);
        assertEqual(415, rejected.status);
        assertEqual('MediaTypeNotAllowed', rejected.code);
    });

    step('the server serves both images at the paths it printed', async () => {
        for (const image of [ JPEG, PNG ]) {
            const response = await fetch(`${ server.origin }${ await getMediaPath(image) }`);
            const bytes = new Uint8Array(await response.arrayBuffer());

            assertEqual(200, response.status, image.name);
            assertEqual(image.contentType, response.headers.get('content-type'));
            assert(isSameBytes(image.bytes, bytes), `other bytes were served for ${ image.name }`);
        }
    });

    step('the same images again give the same paths, and nothing new is stored', async () => {
        const { uploaded } = dataOf(await kixxDev(uploadOf([ JPEG, PNG ])));

        assertEqual(await describeUploads([ JPEG, PNG ], false), describeResults(uploaded));
    });

    // The arguments that upload files, each named by absolute path:
    // `kixx-dev` runs in the project's directory.
    function uploadOf(files) {
        return [ 'media', 'upload', '-e', 'production', ...files.flatMap((file) => [ '--file', fileOf(file) ]) ];
    }

    function fileOf({ name }) {
        return path.join(filesDirectory, name);
    }

    // What describeResults() makes of a run that uploaded these images.
    async function describeUploads(images, created) {
        const lines = await Promise.all(images.map(async (image) => {
            return [ fileOf(image), await getMediaPath(image), image.contentType, image.bytes.byteLength, created ].join(' ');
        }));

        return lines.join('\n');
    }

    function describeResults(uploaded) {
        return uploaded
            .map(({ file, path: pathname, contentType, size, created }) => [ file, pathname, contentType, size, created ].join(' '))
            .join('\n');
    }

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

    // Runs `kixx-dev <args> --json <project>` with the deploy key in its
    // environment, and checks the key shows up in nothing it wrote.
    async function kixxDev(args) {
        let result = null;
        let failure = null;

        try {
            result = await runCommand({
                command: runtime.command,
                args: [ ...runtime.args, KIXX_DEV, ...args, '--json', projectDirectory ],
                cwd: projectDirectory,
                env: { ...childEnvironment, KIXX_DEPLOY_KEY: server.deployKey.key },
                timeout: KIXX_DEV_TIMEOUT_MS,
            });
        } catch (error) {
            failure = error;
        }

        // A run that was killed at its timeout: what it wrote says how far it
        // got. The new error has no cause, because the runner prints a cause
        // with its output as it is.
        if (failure) {
            throw new Error(redact([
                failure.message,
                `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
            ].join('\n')));
        }

        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeRun() shows what it wrote.
        }

        lastRun = { args, envelope, ...result };

        assertFalsy(result.stdout.includes(server.deployKey.key), 'kixx-dev wrote the deploy key to stdout');
        assertFalsy(result.stderr.includes(server.deployKey.key), 'kixx-dev wrote the deploy key to stderr');

        return lastRun;
    }

    function redact(text) {
        return server ? text.replaceAll(server.deployKey.key, '[a deploy key]') : text;
    }

    function describeFailure(error, { args, exitCode, stdout, stderr }) {
        const described = new Error(redact([
            error.message,
            '',
            'The step\'s last kixx-dev run:',
            `kixx-dev ${ args.join(' ') }`,
            `exit code: ${ exitCode }`,
            `stdout: ${ stdout.trim() || '(nothing)' }`,
            `stderr: ${ stderr.trim() || '(nothing)' }`,
        ].join('\n')));

        described.name = error.name;

        return described;
    }
});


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
