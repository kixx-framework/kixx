/**
 * The real `kixx-dev`, run as a child process the way a developer runs it,
 * against a real server and a real git repository: set up the environment,
 * pre-stage a build, publish, meet each refusal, list the history, and roll
 * back.
 *
 * The project is a copy of the built test app, made a git repository whose
 * only remote is a bare repository in a temporary directory, so nothing here
 * uses the network. The server runs that copy with production settings.
 *
 * The steps run in order and each needs what the one before left: the
 * commits, the Releases, and what the build serves. A step is a block of its
 * own, with at most two `kixx-dev` runs, because every block gets 10 seconds.
 *
 * The deploy key is a secret. It reaches `kixx-dev` in its environment only,
 * and nothing here prints it or puts it in an assertion message.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';
import { generateDeployKey } from '../../../kixx/deploy-key/mod.js';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import {
    copyBuild,
    createServerEnvironment,
    makeTemporaryDirectory,
    removeDirectory,
    report,
    startLocalServer,
} from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

const API = '/publishing-api/v1';

// Two `kixx-dev` runs and the git commands between them must end inside a
// block's 10 seconds.
const KIXX_DEV_TIMEOUT_MS = 4500;
const GIT_TIMEOUT_MS = 3000;

// Letters, digits, and hyphens only: a build id is one path segment.
const RUN_ID = `${ Date.now() }-${ crypto.randomUUID() }`;

// Two builds no server runs.
const OTHER_BUILD_ID = `other-${ RUN_ID }`;
const NEXT_BUILD_ID = `other2-${ RUN_ID }`;

// What the edited about page shows.
const EDIT_MARKER = `edited-${ RUN_ID }`;

const RUNTIME = process.versions.deno ? `Deno ${ process.versions.deno }` : `Node.js ${ process.versions.node }`;

const RELEASE_ID_PATTERN = /^[a-z2-7]{26}$/;
const CODE_FINGERPRINT_PATTERN = /^kxfp1:[0-9a-f]{64}$/;


describeOnTarget([ 'local' ], 'local: kixx-dev publish', ({ before, after, it }) => {
    const runtime = getRuntimeCommand(process);

    // What a message must never show.
    const secrets = [];

    // How long each `kixx-dev` run took, for the one line this file reports.
    const durations = [];

    const commits = {};
    const releases = {};

    let gitDirectory = null;
    let projectDirectory = null;
    let childEnvironment = null;
    let server = null;

    let lastRun = null;
    let failedStep = null;

    before(async () => {
        gitDirectory = await makeTemporaryDirectory('git');
        projectDirectory = await copyBuild();
        childEnvironment = await createChildEnvironment(gitDirectory);

        const remote = path.join(gitDirectory, 'origin.git');

        await git([ 'init', '--quiet', '--bare', '--initial-branch=main', remote ], gitDirectory);
        await git([ 'init', '--quiet', '--initial-branch=main' ]);
        await git([ 'add', '-A' ]);
        await git([ 'commit', '--quiet', '-m', 'Add the test app' ]);
        await git([ 'remote', 'add', 'origin', remote ]);
        await git([ 'push', '--quiet', '-u', 'origin', 'main' ]);
    });

    // Its data directory is outside the project, so the working tree stays
    // clean while it runs.
    before(async () => {
        server = await startLocalServer({ projectDirectory });

        secrets.push(server.deployKey.key);
    });

    after(async () => {
        await server?.close();

        if (projectDirectory) {
            await removeDirectory(projectDirectory);
        }

        if (gitDirectory) {
            await removeDirectory(gitDirectory);
        }

        if (durations.length > 0) {
            const slowest = durations.reduce((a, b) => (b.milliseconds > a.milliseconds ? b : a));

            report(
                `[local: kixx-dev publish] on ${ RUNTIME }: kixx-dev ran ${ durations.length } times, and the slowest run `
                + `took ${ slowest.milliseconds } ms (${ slowest.command })`,
            );
        }
    });

    step('env create records the site origin, and the developer commits and pushes it', async () => {
        const created = dataOf(await kixxDev([ 'env', 'create', 'production', '--origin', server.origin ]));

        assertEqual('production', created.name);
        assertEqual('main', created.branch);
        assertEqual(server.origin, created.origin);

        commits.c1 = await commitAll('Set up the production environment');
        await push();
    });

    step('publish is refused while the running build has no Release (exit 21)', async () => {
        const refused = refusalOf(await kixxDev([ 'publish', '-e', 'production' ]), 22, 'BuildNotFound');

        assertEqual(server.buildId, refused.data?.buildId);
        assertEqual(503, (await getPage('/about')).status);
    });

    step('a dry run of a pre-stage passes every check and writes nothing', async () => {
        const dryRun = dataOf(await kixxDev([ 'publish', '-e', 'production', '--build-id', server.buildId, '--dry-run' ]));

        assertEqual(true, dryRun.dryRun);
        assertEqual('prestage', dryRun.intent);
        assertEqual(server.buildId, dryRun.buildId);
        assertEqual(commits.c1, dryRun.sourceRevision);
        assertEqual(null, dryRun.releaseId);

        assertEqual(404, await getBuildStatus(server.buildId));
    });

    step('a pre-stage of another build stores a Release and leaves the running build alone', async () => {
        const staged = dataOf(await kixxDev([ 'publish', '-e', 'production', '--build-id', OTHER_BUILD_ID ]));

        assertEqual('prestage', staged.intent);
        assertEqual(OTHER_BUILD_ID, staged.buildId);
        assertEqual(server.buildId, staged.runningBuildId);
        assertMatches(RELEASE_ID_PATTERN, staged.releaseId);

        // The dry run before it uploaded nothing.
        assertEqual(0, staged.objects.matched);
        assertEqual(staged.objects.total, staged.objects.uploaded);

        releases.r1 = staged.releaseId;

        assertEqual(commits.c1, (await readRelease(releases.r1)).provenance.sourceRevision);
        assertEqual(404, await getBuildStatus(server.buildId));
    });

    step('a pre-stage of the running build from a later commit with other code puts the same Release live', async () => {
        await appendToFile('virtual-hosts.js', `\n// A code change made by the integration suite: ${ RUN_ID }\n`);

        commits.c2 = await commitAll('Change the code');
        await push();

        const staged = dataOf(await kixxDev([ 'publish', '-e', 'production', '--build-id', server.buildId ]));

        assertEqual('prestage', staged.intent);
        assertEqual(commits.c2, staged.sourceRevision);
        // The content didn't change, so neither did the Release.
        assertEqual(releases.r1, staged.releaseId);

        assertEqual(200, (await getPage('/about')).status);

        const build = await readBuild(server.buildId);

        assertEqual(releases.r1, build.releaseId);
        assertEqual(commits.c2, build.code?.revision);
        assertEqual(commits.c2, build.liveSourceRevision);
        assertMatches(CODE_FINGERPRINT_PATTERN, build.code?.fingerprint);
        assertEqual(staged.codeFingerprint, build.code?.fingerprint);

        // A Release keeps its first record.
        assertEqual(commits.c1, (await readRelease(releases.r1)).provenance.sourceRevision);
    });

    step('a content-only publish puts an edited page live, with no restart', async () => {
        await appendToFile('pages/about/page.html', `<p>${ EDIT_MARKER }</p>\n`);

        commits.c3 = await commitAll('Edit the about page');
        await push();

        const published = dataOf(await kixxDev([ 'publish', '-e', 'production' ]));

        assertEqual('publish', published.intent);
        assertEqual(server.buildId, published.buildId);
        assertEqual(commits.c3, published.sourceRevision);
        assertMatches(RELEASE_ID_PATTERN, published.releaseId);
        assert(published.releaseId !== releases.r1, 'the edit made no new Release');

        releases.r2 = published.releaseId;

        const page = await getPage('/about');

        assertEqual(200, page.status);
        assertMatches(EDIT_MARKER, page.text);
    });

    step('publish refuses an untracked file (exit 15), then a commit that is not pushed (exit 16)', async () => {
        const untracked = path.join(projectDirectory, 'untracked.txt');

        await fsp.writeFile(untracked, 'In no commit.\n');

        const dirty = refusalOf(await kixxDev([ 'publish', '-e', 'production' ]), 15, 'WorkingTreeDirty');

        assertEqual('?? untracked.txt', (dirty.data?.entries ?? []).map((entry) => `${ entry.status } ${ entry.path }`).join(', '));

        await fsp.rm(untracked);
        await git([ 'commit', '--quiet', '--allow-empty', '-m', 'Change nothing' ]);

        commits.c4 = await git([ 'rev-parse', 'HEAD' ]);

        const unpushed = refusalOf(await kixxDev([ 'publish', '-e', 'production' ]), 16, 'CommitNotPushed');

        assertEqual(commits.c4, unpushed.data?.head);
        assertEqual('main', unpushed.data?.branch);
        assertEqual('not-contained', unpushed.data?.reason);

        await push();
    });

    step('release list shows both Releases, the live one, and the two Activations of the build', async () => {
        const history = dataOf(await kixxDev([ 'release', 'list', '-e', 'production' ]));

        assertEqual(server.buildId, history.runningBuildId);
        assertEqual(releases.r2, history.liveReleaseId);
        assertEqual(commits.c3, history.liveSourceRevision);

        // Newest first, each with the commit it was first published from.
        assertEqual(
            `${ releases.r2 } from ${ commits.c3 } (live), ${ releases.r1 } from ${ commits.c1 }`,
            history.releases.map(({ releaseId, sourceRevision, live }) => {
                return `${ releaseId } from ${ sourceRevision }${ live ? ' (live)' : '' }`;
            }).join(', '),
        );

        // Newest first, each with the commit the build went live from.
        assertEqual(
            `to ${ releases.r2 } at ${ commits.c3 }, to ${ releases.r1 } at ${ commits.c2 }`,
            history.activations.map(({ toReleaseId, sourceRevision }) => `to ${ toReleaseId } at ${ sourceRevision }`).join(', '),
        );
    });

    // The Release was first recorded at one commit, and the build went live
    // with it from a later commit with other code. The rollback names the
    // later one: the commit this build served the Release from.
    step('release assign rolls the build back to a Release it served, at the commit it served it from', async () => {
        const rolledBack = dataOf(await kixxDev([ 'release', 'assign', releases.r1, '-e', 'production' ]));

        assertEqual(server.buildId, rolledBack.buildId);
        assertEqual(releases.r1, rolledBack.releaseId);
        assertEqual(releases.r2, rolledBack.previousReleaseId);
        assertEqual(false, rolledBack.unchanged);
        assertEqual(commits.c2, rolledBack.sourceRevision);
        assertMatches('git is ahead of the site', rolledBack.warning);

        const page = await getPage('/about');

        assertEqual(200, page.status);
        assertMatches('<h1>About</h1>', page.text);
        assertFalsy(page.text.includes(EDIT_MARKER), 'the page still shows the edit');

        const [ newest ] = await readActivations(server.buildId);

        assertEqual('rollback', newest.reason);
        assertEqual(releases.r1, newest.toReleaseId);
        assertEqual(commits.c2, newest.sourceRevision);
    });

    step('the next publish from the branch puts the newer content back, as the rollback warned', async () => {
        const published = dataOf(await kixxDev([ 'publish', '-e', 'production' ]));

        assertEqual('publish', published.intent);
        assertEqual(commits.c4, published.sourceRevision);
        assertEqual(releases.r2, published.releaseId);

        assertMatches(EDIT_MARKER, (await getPage('/about')).text);
        assertEqual(commits.c4, (await readBuild(server.buildId)).liveSourceRevision);
    });

    step('publish from a clone that is behind the live commit is refused (exit 17)', async () => {
        const cloneDirectory = path.join(gitDirectory, 'second-clone');

        await git([ 'clone', '--quiet', path.join(gitDirectory, 'origin.git'), cloneDirectory ], gitDirectory);
        await git([ 'checkout', '--quiet', '--detach', commits.c2 ], cloneDirectory);

        const refused = refusalOf(
            await kixxDev([ 'publish', '-e', 'production' ], { directory: cloneDirectory }),
            17,
            'LiveCommitNotContained',
        );

        assertEqual(commits.c4, refused.data?.liveSourceRevision);
        assertEqual(commits.c2, refused.data?.head);
    });

    step('a commit with other code is refused for the running build (exit 18), and pre-staged for the next', async () => {
        await appendToFile('virtual-hosts.js', `// A second code change made by the integration suite: ${ RUN_ID }\n`);
        await appendToFile('pages/about/page.html', `<p>second-${ EDIT_MARKER }</p>\n`);

        commits.c5 = await commitAll('Change the code and the about page');
        await push();

        const refused = refusalOf(await kixxDev([ 'publish', '-e', 'production' ]), 18, 'CodeFingerprintMismatch');

        assertEqual(server.buildId, refused.data?.buildId);
        assertEqual(commits.c2, refused.data?.buildRevision);

        const staged = dataOf(await kixxDev([ 'publish', '-e', 'production', '--build-id', NEXT_BUILD_ID ]));

        assertEqual('prestage', staged.intent);
        assertEqual(NEXT_BUILD_ID, staged.buildId);
        assertEqual(commits.c5, staged.sourceRevision);
        assertMatches(RELEASE_ID_PATTERN, staged.releaseId);
        assert(staged.releaseId !== releases.r1 && staged.releaseId !== releases.r2, 'the edit made no new Release');

        releases.r3 = staged.releaseId;

        // The running build serves what it served.
        assertEqual(releases.r2, (await readBuild(server.buildId)).releaseId);
    });

    step('release assign refuses a Release the running build never served, and writes nothing', async () => {
        const before = await readBuild(server.buildId);

        const refused = refusalOf(await kixxDev([ 'release', 'assign', releases.r3, '-e', 'production' ]), 2, 'UsageError');

        assertMatches(`Build "${ server.buildId }"`, refused.error.message);
        assertMatches('has never served', refused.error.message);

        const after = await readBuild(server.buildId);

        assertEqual(releases.r2, after.releaseId);
        assertEqual(before.assignmentId, after.assignmentId);
        assertEqual(before.liveSourceRevision, after.liveSourceRevision);
    });

    step('a wrong deploy key is refused, and kixx-dev prints it nowhere', async () => {
        const wrong = await generateDeployKey();

        secrets.push(wrong.key);

        const run = await kixxDev([ 'publish', '-e', 'production' ], { deployKey: wrong.key });

        // Each with a message of its own, which shows nothing the run wrote.
        assertFalsy(run.stdout.includes(wrong.key), 'kixx-dev wrote the deploy key to stdout');
        assertFalsy(run.stderr.includes(wrong.key), 'kixx-dev wrote the deploy key to stderr');

        const refused = refusalOf(run, 2, 'DeployKeyRejectedError');

        // It says where the key was read from.
        assertMatches('KIXX_DEPLOY_KEY', refused.error.message);
    });

    // A step, as a test of its own. One that fails stops the ones after it,
    // which could only fail for the same reason, and its error shows the
    // step's last `kixx-dev` run.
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

    // Runs `kixx-dev <args> --json <directory>` with the deploy key in its
    // environment.
    async function kixxDev(args, options = {}) {
        const { directory = projectDirectory, deployKey = server.deployKey.key } = options;
        const started = Date.now();

        let result = null;
        let failure = null;

        try {
            result = await runCommand({
                command: runtime.command,
                args: [ ...runtime.args, KIXX_DEV, ...args, '--json', directory ],
                cwd: directory,
                env: { ...childEnvironment, KIXX_DEPLOY_KEY: deployKey },
                timeout: KIXX_DEV_TIMEOUT_MS,
            });
        } catch (error) {
            failure = error;
        }

        // A run that was killed at its timeout: what it wrote says how far it
        // got. The error is a new one with no cause, because the runner
        // prints a cause with its `stdout` and `stderr` as they are.
        if (failure) {
            throw new Error(redact([
                failure.message,
                `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
            ].join('\n')));
        }

        durations.push({
            command: args.join(' ').replaceAll(RUN_ID, '<run id>').replaceAll(server.buildId, '<running build>'),
            milliseconds: Date.now() - started,
        });

        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeRun() shows what it wrote.
        }

        lastRun = { args, envelope, ...result };

        return lastRun;
    }

    // The data of a run that succeeded.
    function dataOf(run) {
        assertEqual(0, run.exitCode, 'the exit code');
        assertEqual(true, run.envelope?.ok, 'the envelope\'s "ok"');
        assert(run.envelope.data, 'the envelope has no data');

        return run.envelope.data;
    }

    // The envelope of a run that was refused, with its `error` and `data`.
    function refusalOf(run, exitCode, errorCode) {
        assertEqual(exitCode, run.exitCode, 'the exit code');
        assertEqual(false, run.envelope?.ok, 'the envelope\'s "ok"');
        assertEqual(errorCode, run.envelope.error?.code, 'the envelope\'s error code');
        assertEqual(exitCode, run.envelope.error?.exitCode, 'the envelope\'s exit code');

        return run.envelope;
    }

    // The error of a failed step, with the step's last run: its exit code,
    // its envelope, and what it printed. Never its environment.
    function describeFailure(error, run) {
        const described = new Error(`${ error.message }\n\nThe step's last kixx-dev run:\n${ describeRun(run) }`, { cause: error });

        described.name = error.name;

        return described;
    }

    function describeRun({ args, exitCode, stdout, stderr }) {
        return redact([
            `kixx-dev ${ args.join(' ') }`,
            `exit code: ${ exitCode }`,
            `stdout: ${ stdout.trim() || '(nothing)' }`,
            `stderr: ${ stderr.trim() || '(nothing)' }`,
        ].join('\n'));
    }

    // `kixx-dev` never prints a deploy key. Should it, the key still doesn't
    // reach this suite's output.
    function redact(text) {
        return secrets.reduce((redacted, secret) => redacted.replaceAll(secret, '[a deploy key]'), text);
    }

    // Runs git in the project, or in another directory, and resolves what it
    // printed.
    async function git(args, directory = projectDirectory) {
        const result = await runCommand({
            command: 'git',
            args,
            cwd: directory,
            env: childEnvironment,
            timeout: GIT_TIMEOUT_MS,
        });

        assertEqual(0, result.exitCode, `git ${ args.join(' ') }: ${ result.stderr.trim() }`);

        return result.stdout.trim();
    }

    // Commits everything in the working tree and resolves the commit's id.
    async function commitAll(message) {
        await git([ 'add', '-A' ]);
        await git([ 'commit', '--quiet', '-m', message ]);

        return await git([ 'rev-parse', 'HEAD' ]);
    }

    function push() {
        return git([ 'push', '--quiet', 'origin', 'main' ]);
    }

    function appendToFile(pathname, text) {
        return fsp.appendFile(path.join(projectDirectory, pathname), text);
    }

    async function getPage(pathname) {
        const response = await server.fetch(pathname);

        return { status: response.status, text: await response.text() };
    }

    async function getBuildStatus(buildId) {
        const response = await server.fetch(buildPath(buildId));

        await response.arrayBuffer();

        return response.status;
    }

    async function readBuild(buildId) {
        return (await readDocument(buildPath(buildId))).data.attributes;
    }

    // The build's Activations, newest first. One page holds them all.
    async function readActivations(buildId) {
        return (await readDocument(`${ buildPath(buildId) }/activations`)).data.map(({ attributes }) => attributes);
    }

    async function readRelease(releaseId) {
        return (await readDocument(`${ API }/releases/${ encodeURIComponent(releaseId) }`)).data.attributes;
    }

    async function readDocument(pathname) {
        const response = await server.fetch(pathname);
        const text = await response.text();

        assertEqual(200, response.status, `GET ${ pathname }: ${ text.slice(0, 500) }`);

        return JSON.parse(text);
    }
});


function buildPath(buildId) {
    return `${ API }/builds/${ encodeURIComponent(buildId) }`;
}

/**
 * The environment of every child this file starts, `kixx-dev` and git alike:
 * the runner's own, without the integration suite's variables (the target's
 * deploy key among them), without a deploy key of the developer's, and
 * without anything that points git at another repository.
 *
 * Git gets a commit identity (a CI runner has none), and no system or user
 * config, so the result doesn't depend on the machine. The config it does get
 * stops git tidying a repository in the background: that process could still
 * be writing when the directories are removed.
 *
 * @param {string} directory - Where the two config files are written
 * @returns {Promise<Object<string, string>>}
 */
async function createChildEnvironment(directory) {
    const globalConfig = path.join(directory, 'gitconfig');
    const systemConfig = path.join(directory, 'gitconfig-system');
    const excludesFile = path.join(directory, 'gitignore');

    await fsp.writeFile(systemConfig, '');
    await fsp.writeFile(excludesFile, '');

    await fsp.writeFile(globalConfig, [
        '[gc]',
        '\tauto = 0',
        '[maintenance]',
        '\tauto = false',
        '[core]',
        `\texcludesFile = ${ excludesFile }`,
        '',
    ].join('\n'));

    const inherited = Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
        return !name.startsWith('GIT_') && name !== 'KIXX_DEPLOY_KEY';
    });

    return {
        ...Object.fromEntries(inherited),
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_AUTHOR_NAME: 'Kixx Integration Suite',
        GIT_AUTHOR_EMAIL: 'integration-suite@kixx.invalid',
        GIT_COMMITTER_NAME: 'Kixx Integration Suite',
        GIT_COMMITTER_EMAIL: 'integration-suite@kixx.invalid',
    };
}
