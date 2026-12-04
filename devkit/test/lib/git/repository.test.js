import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    DEEPEN_STEPS,
    assertCleanWorkingTree,
    assertPushed,
    containsCommit,
    describeRepository,
    listTree,
} from '../../../lib/git/repository.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeRunProcess from '../../helpers/fake-run-process.js';


const DIRECTORY = '/projects/my-site';
const BRANCH = 'main';
const HEAD = 'a'.repeat(40);
const LIVE = 'b'.repeat(40);

const SSH_CONFIG = 'config --get core.sshCommand';
const IS_SHALLOW = 'rev-parse --is-shallow-repository';
const HEAD_ON_LOCAL_REF = `merge-base --is-ancestor ${ HEAD } refs/remotes/origin/${ BRANCH }`;
const HEAD_ON_FETCH_HEAD = `merge-base --is-ancestor ${ HEAD } FETCH_HEAD`;
const FETCH_BRANCH = `fetch origin ${ BRANCH }`;
const LS_REMOTE = `ls-remote --exit-code --heads origin refs/heads/${ BRANCH }`;
const SHOW_CURRENT = 'branch --show-current';
const LIVE_IN_HEAD = `merge-base --is-ancestor ${ LIVE } ${ HEAD }`;
const HEAD_IN_LIVE = `merge-base --is-ancestor ${ HEAD } ${ LIVE }`;
const UNSHALLOW = 'fetch --unshallow origin';

// Every fetch of the shallow loop, in order.
const SHALLOW_FETCHES = Object.freeze([
    FETCH_BRANCH,
    ...DEEPEN_STEPS.map((depth) => `fetch --deepen=${ depth } origin ${ BRANCH }`),
    UNSHALLOW,
]);

// The commands of a repository that is the top folder of a complete clone.
const HEALTHY_REPOSITORY = Object.freeze({
    'rev-parse --show-prefix': { stdoutText: '\n' },
    'rev-parse --verify --quiet HEAD': { stdoutText: `${ HEAD }\n` },
    [IS_SHALLOW]: { stdoutText: 'false\n' },
    'remote get-url origin': { stdoutText: 'git@github.com:example/my-site.git\n' },
});


// A git that answers each command, named by its arguments, from a table. A
// list of results is used in order, and its last one repeats. A command the
// table lacks fails the test, so nothing runs that the test did not expect.
function makeGit(table) {
    const counts = new Map();

    return createFakeRunProcess((call) => {
        const key = call.args.join(' ');

        if (!Object.hasOwn(table, key)) {
            if (key === SSH_CONFIG) {
                return { exitCode: 1 };
            }

            throw new Error(`Unexpected command: git ${ key }`);
        }

        const count = counts.get(key) ?? 0;
        const answers = Array.isArray(table[key]) ? table[key] : [ table[key] ];
        const answer = answers[Math.min(count, answers.length - 1)];

        counts.set(key, count + 1);

        return typeof answer === 'function' ? answer(call) : answer;
    });
}

// A shallow clone whose answers depend on how many fetches have run.
function makeShallowGit(options) {
    const {
        yesAfter = Infinity,
        aheadAfter = Infinity,
        completeAfter = Infinity,
        failAt = Infinity,
        unknown = 128,
    } = options ?? {};

    let fetches = 0;

    return createFakeRunProcess(({ args }) => {
        const key = args.join(' ');

        if (key === SSH_CONFIG) {
            return { exitCode: 1 };
        }

        if (key === IS_SHALLOW) {
            return { stdoutText: fetches >= completeAfter ? 'false\n' : 'true\n' };
        }

        if (key === LIVE_IN_HEAD) {
            return { exitCode: fetches >= yesAfter ? 0 : unknown };
        }

        if (key === HEAD_IN_LIVE) {
            return { exitCode: fetches >= aheadAfter ? 0 : unknown };
        }

        if (args[0] === 'fetch') {
            fetches += 1;
            return { exitCode: fetches === failAt ? 128 : 0 };
        }

        throw new Error(`Unexpected command: git ${ key }`);
    });
}

// What ran, without the read of the ssh command a fetch is prepared with.
function listCommands(runProcess) {
    return runProcess.calls.map(({ args }) => args.join(' ')).filter((key) => key !== SSH_CONFIG);
}

function listFetches(runProcess) {
    return listCommands(runProcess).filter((key) => key.startsWith('fetch '));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('git/repository', ({ describe }) => {

    describe('describeRepository()', ({ it }) => {
        it('resolves the head, the shallowness, and the origin URL', async () => {
            const runProcess = makeGit(HEALTHY_REPOSITORY);

            const result = await describeRepository({ directory: DIRECTORY, runProcess });

            assertEqual('head,isShallow,originUrl', Object.keys(result).join(','));
            assertEqual(HEAD, result.head);
            assertEqual(false, result.isShallow);
            assertEqual('git@github.com:example/my-site.git', result.originUrl);
        });

        it('asks git four questions in the project directory, printing nothing', async () => {
            const runProcess = makeGit(HEALTHY_REPOSITORY);

            await describeRepository({ directory: DIRECTORY, runProcess });

            assertEqual(Object.keys(HEALTHY_REPOSITORY).join('\n'), listCommands(runProcess).join('\n'));

            for (const call of runProcess.calls) {
                assertEqual('git', call.command);
                assertEqual(DIRECTORY, call.cwd);
                assertEqual(true, call.captureStdout);
                assertEqual(undefined, call.stdout);
            }

            // What git says is dropped, but for the first question.
            assertEqual('object,undefined,undefined,undefined', runProcess.calls.map(({ stderr }) => typeof stderr).join(','));
        });

        it('reports a shallow repository', async () => {
            const runProcess = makeGit({ ...HEALTHY_REPOSITORY, [IS_SHALLOW]: { stdoutText: 'true\n' } });

            assertEqual(true, (await describeRepository({ directory: DIRECTORY, runProcess })).isShallow);
        });

        it('accepts a SHA-256 commit id', async () => {
            const head = 'c'.repeat(64);
            const runProcess = makeGit({ ...HEALTHY_REPOSITORY, 'rev-parse --verify --quiet HEAD': { stdoutText: `${ head }\n` } });

            assertEqual(head, (await describeRepository({ directory: DIRECTORY, runProcess })).head);
        });

        it('refuses with GitNotReady when git is not installed', async () => {
            const runProcess = makeGit({ 'rev-parse --show-prefix': { notFound: true } });

            const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess }));

            assertEqual('GitNotReadyError', error?.name);
            assertEqual('GitNotReady', error.code);
            assertMatches('Install git', error.message);
        });

        it('refuses a directory that is not in a repository, with the steps to make one', async () => {
            const runProcess = makeGit({ 'rev-parse --show-prefix': { exitCode: 128 } });

            const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess }));

            assertEqual('UsageError', error?.name);
            assertEqual('UsageError', error.code);
            assertMatches(DIRECTORY, error.message);
            assertMatches('is not in a git repository', error.message);
            assertMatches('git init', error.message);
            assertMatches('git remote add origin <url>', error.message);
            assert(!error.message.includes('git said'), error.message);
            assertEqual(1, runProcess.calls.length);
        });

        it('adds what git said about a repository it refused', async () => {
            const runProcess = makeGit({
                'rev-parse --show-prefix': {
                    exitCode: 128,
                    writeStderr: 'fatal: detected dubious ownership in repository at \'/projects/my-site\'\n',
                },
            });

            const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess }));

            assertEqual('UsageError', error?.name);
            assert(
                error.message.endsWith('\ngit said: fatal: detected dubious ownership in repository at \'/projects/my-site\''),
                error.message,
            );
        });

        it('refuses a project below the top of its repository, naming both directories', async () => {
            const runProcess = makeGit({
                'rev-parse --show-prefix': { stdoutText: 'sites/blog/\n' },
                'rev-parse --show-toplevel': { stdoutText: '/projects/monorepo\n' },
            });

            const error = await catchAsyncError(() => describeRepository({ directory: '/projects/monorepo/sites/blog', runProcess }));

            assertEqual('UsageError', error?.name);
            assertMatches('/projects/monorepo/sites/blog is not the top folder', error.message);
            assertMatches('which is /projects/monorepo.', error.message);
        });

        it('refuses a repository with no commit', async () => {
            const runProcess = makeGit({ ...HEALTHY_REPOSITORY, 'rev-parse --verify --quiet HEAD': { exitCode: 1 } });

            const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess }));

            assertEqual('UsageError', error?.name);
            assertMatches('has no commit yet. Commit your work first.', error.message);
        });

        it('refuses a repository with no remote named origin, whichever way git says so', async () => {
            for (const exitCode of [ 2, 128 ]) {
                const runProcess = makeGit({ ...HEALTHY_REPOSITORY, 'remote get-url origin': { exitCode } });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess }));

                assertEqual('UsageError', error?.name);
                assertMatches('has no remote named "origin"', error.message);
                assertMatches('git remote add origin <url>', error.message);
            }
        });

        it('throws a defect for an exit code git should not give', async () => {
            const tables = [
                { 'rev-parse --show-prefix': { exitCode: 2 } },
                { ...HEALTHY_REPOSITORY, 'rev-parse --verify --quiet HEAD': { exitCode: 128 } },
                { ...HEALTHY_REPOSITORY, [IS_SHALLOW]: { exitCode: 1 } },
            ];

            for (const table of tables) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess: makeGit(table) }));

                assertEqual('Error', error?.name);
                assertMatches(/^git rev-parse .+ exited with code \d+\.$/, error.message);
            }
        });

        it('throws a defect for output that is not what git prints', async () => {
            const tables = [
                { ...HEALTHY_REPOSITORY, 'rev-parse --verify --quiet HEAD': { stdoutText: 'HEAD\n' } },
                { ...HEALTHY_REPOSITORY, 'rev-parse --verify --quiet HEAD': { stdoutText: `${ HEAD.toUpperCase() }\n` } },
                { ...HEALTHY_REPOSITORY, [IS_SHALLOW]: { stdoutText: 'maybe\n' } },
            ];

            for (const table of tables) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => describeRepository({ directory: DIRECTORY, runProcess: makeGit(table) }));

                assertEqual('Error', error?.name);
            }
        });

        it('requires a directory', async () => {
            const error = await catchAsyncError(() => describeRepository({ runProcess: makeGit({}) }));

            assertEqual('AssertionError', error?.name);
        });
    });

    describe('assertCleanWorkingTree()', ({ it }) => {
        const STATUS = 'status --porcelain --untracked-files=normal';

        it('passes when git reports nothing', async () => {
            const runProcess = makeGit({ [STATUS]: { stdoutText: '' } });

            assertEqual(undefined, await assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));
            assertEqual(STATUS, listCommands(runProcess).join('\n'));
            assertEqual(DIRECTORY, runProcess.calls[0].cwd);
            assertEqual(true, runProcess.calls[0].captureStdout);
        });

        it('refuses a tree with changes, showing git\'s lines and returning them as data', async () => {
            const runProcess = makeGit({ [STATUS]: { stdoutText: ' M pages/about/page.json\nA  app/new.js\n?? pages/draft/\n' } });

            const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));

            assertEqual('WorkingTreeDirtyError', error?.name);
            assertEqual('WorkingTreeDirty', error.code);
            assertEqual(
                'The working tree has 3 changes that are not committed, so the files on disk differ from the commit:\n'
                + '   M pages/about/page.json\n'
                + '  A  app/new.js\n'
                + '  ?? pages/draft/\n'
                + 'Commit or stash your changes, then run the command again. '
                + 'Commit the untracked files (??) too, or add them to .gitignore.',
                error.message,
            );
            assertEqual(
                JSON.stringify({
                    entries: [
                        { status: ' M', path: 'pages/about/page.json' },
                        { status: 'A ', path: 'app/new.js' },
                        { status: '??', path: 'pages/draft/' },
                    ],
                }),
                JSON.stringify(error.data),
            );
        });

        it('says nothing about untracked files when there are none', async () => {
            const runProcess = makeGit({ [STATUS]: { stdoutText: ' M a.txt\n' } });

            const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));

            assertMatches('The working tree has 1 change that is not committed', error.message);
            assert(!error.message.includes('untracked'), error.message);
            assert(error.message.endsWith('then run the command again.'), error.message);
        });

        it('shows 20 lines and counts the rest, with every entry in the data', async () => {
            const lines = Array.from({ length: 23 }, (_, index) => `?? file-${ index + 1 }.txt`);
            const runProcess = makeGit({ [STATUS]: { stdoutText: `${ lines.join('\n') }\n` } });

            const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));

            assertMatches('has 23 changes that are', error.message);
            assertMatches('  ?? file-20.txt\n  ...and 3 more.\n', error.message);
            assert(!error.message.includes('file-21.txt'), error.message);
            assertEqual(23, error.data.entries.length);
            assertEqual('file-23.txt', error.data.entries.at(-1).path);
        });

        it('throws a defect when git status fails', async () => {
            const runProcess = makeGit({ [STATUS]: { exitCode: 128 } });

            const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));

            assertEqual('Error', error?.name);
            assertEqual(`git ${ STATUS } exited with code 128.`, error.message);
        });

        it('refuses with GitNotReady when git is not installed', async () => {
            const runProcess = makeGit({ [STATUS]: { notFound: true } });

            const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: DIRECTORY, runProcess }));

            assertEqual('GitNotReady', error?.code);
        });
    });

    describe('assertPushed()', ({ it }) => {
        const options = { directory: DIRECTORY, head: HEAD, branch: BRANCH, env: {} };

        it('passes on the local ref alone, with no fetch', async () => {
            const runProcess = makeGit({ [HEAD_ON_LOCAL_REF]: { exitCode: 0 } });

            const result = await assertPushed({ ...options, runProcess });

            assertEqual(false, result.fetched);
            assertEqual(1, runProcess.calls.length);
            assertEqual(HEAD_ON_LOCAL_REF, listCommands(runProcess).join('\n'));
            assertEqual(undefined, runProcess.calls[0].stderr, 'what git says about a no is dropped');
        });

        it('fetches the branch once when the local ref says no, and asks FETCH_HEAD', async () => {
            for (const exitCode of [ 1, 128 ]) {
                const runProcess = makeGit({
                    [HEAD_ON_LOCAL_REF]: { exitCode },
                    [FETCH_BRANCH]: { exitCode: 0 },
                    [HEAD_ON_FETCH_HEAD]: { exitCode: 0 },
                });

                // eslint-disable-next-line no-await-in-loop
                const result = await assertPushed({ ...options, runProcess });

                assertEqual(true, result.fetched);
                assertEqual([ HEAD_ON_LOCAL_REF, FETCH_BRANCH, HEAD_ON_FETCH_HEAD ].join('\n'), listCommands(runProcess).join('\n'));
            }
        });

        it('fetches with prompts turned off, streaming what git prints to stderr', async () => {
            const stderr = captureOutput();
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: { writeStderr: 'From github.com:example/my-site\n' },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 0 },
            });

            await assertPushed({ ...options, env: { PATH: '/bin' }, stderr, runProcess });

            const fetchCall = runProcess.calls.find(({ args }) => args[0] === 'fetch');

            assertEqual('/bin', fetchCall.env.PATH);
            assertEqual('0', fetchCall.env.GIT_TERMINAL_PROMPT);
            assertEqual('ssh -o BatchMode=yes', fetchCall.env.GIT_SSH_COMMAND);
            assertEqual('From github.com:example/my-site\n', stderr.chunks.join(''));
            assertEqual(undefined, fetchCall.stdout);
        });

        it('leaves an ssh command the user set alone', async () => {
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: { exitCode: 0 },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 0 },
            });

            await assertPushed({ ...options, env: { GIT_SSH_COMMAND: 'my-ssh' }, runProcess });

            assertEqual('my-ssh', runProcess.calls.find(({ args }) => args[0] === 'fetch').env.GIT_SSH_COMMAND);
            assert(!runProcess.calls.some(({ args }) => args.join(' ') === SSH_CONFIG), 'reads no ssh command');
        });

        it('refuses a commit that is not on the fetched branch', async () => {
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: { exitCode: 0 },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 1 },
                [SHOW_CURRENT]: { stdoutText: 'main\n' },
            });

            const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

            assertEqual('CommitNotPushedError', error?.name);
            assertEqual('CommitNotPushed', error.code);
            assertEqual(
                'The commit aaaaaaaaaaaa is not on the branch "main" of the git remote "origin". '
                + 'Push it with "git push origin HEAD:main", then run the command again.',
                error.message,
            );
            assertEqual(JSON.stringify({ branch: BRANCH, head: HEAD, reason: 'not-contained' }), JSON.stringify(error.data));
        });

        it('says which branch the commit must be on when another one is checked out', async () => {
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: { exitCode: 0 },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 1 },
                [SHOW_CURRENT]: { stdoutText: 'new-design\n' },
            });

            const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

            assertEqual('CommitNotPushed', error?.code);
            assert(error.message.endsWith(' You are on the branch "new-design": the commit must be on "main".'), error.message);
        });

        it('adds no branch sentence for a detached HEAD, or when git cannot name the branch', async () => {
            for (const current of [ { stdoutText: '\n' }, { exitCode: 129 } ]) {
                const runProcess = makeGit({
                    [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                    [FETCH_BRANCH]: { exitCode: 0 },
                    [HEAD_ON_FETCH_HEAD]: { exitCode: 1 },
                    [SHOW_CURRENT]: current,
                });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

                assertEqual('CommitNotPushed', error?.code);
                assert(error.message.endsWith('then run the command again.'), error.message);
            }
        });

        it('refuses a branch origin does not have, and says how to create it', async () => {
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 128 },
                [FETCH_BRANCH]: { exitCode: 128 },
                [LS_REMOTE]: { exitCode: 2 },
                [SHOW_CURRENT]: { stdoutText: 'main\n' },
            });

            const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

            assertEqual('CommitNotPushedError', error?.name);
            assertEqual('CommitNotPushed', error.code);
            assertEqual(
                'The git remote "origin" has no branch "main", which this environment publishes from. '
                + 'Create it with "git push -u origin main", then run the command again.',
                error.message,
            );
            assertEqual(JSON.stringify({ branch: BRANCH, head: HEAD, reason: 'branch-missing' }), JSON.stringify(error.data));
        });

        it('asks origin for the branch by its whole ref, with prompts turned off and nothing printed', async () => {
            const stderr = captureOutput();
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 128 },
                [FETCH_BRANCH]: { exitCode: 128 },
                [LS_REMOTE]: { exitCode: 2, writeStderr: 'nothing\n' },
                [SHOW_CURRENT]: { stdoutText: 'main\n' },
            });

            await catchAsyncError(() => assertPushed({ ...options, stderr, runProcess }));

            const listing = runProcess.calls.find(({ args }) => args[0] === 'ls-remote');

            assertEqual('0', listing.env.GIT_TERMINAL_PROMPT);
            assertEqual('ssh -o BatchMode=yes', listing.env.GIT_SSH_COMMAND);
            assertEqual(true, listing.captureStdout);
            assertEqual(undefined, listing.stderr);
            assertEqual('', stderr.chunks.join(''));

            // The ssh command is read once for the fetch and the listing.
            assertEqual(1, runProcess.calls.filter(({ args }) => args.join(' ') === SSH_CONFIG).length);
        });

        it('reports a failed fetch as a failed fetch, never as an unpushed commit', async () => {
            for (const exitCode of [ 0, 1, 128 ]) {
                const runProcess = makeGit({
                    [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                    [FETCH_BRANCH]: { exitCode: 128 },
                    [LS_REMOTE]: { exitCode },
                });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

                assertEqual('GitFetchFailedError', error?.name);
                assertEqual('GitFetchFailedError', error.code);
                assertMatches('git could not fetch the branch "main" from the git remote "origin"', error.message);
                assertMatches('not the same as an unpushed commit', error.message);
                assert(!Object.hasOwn(error, 'data'), 'no data');
            }
        });

        it('takes the credentials of the origin URL out of what a fetch prints', async () => {
            const originUrl = 'https://someone:ghp_secret@github.com/example/my-site.git';
            const stderr = captureOutput();

            // The URL arrives split between two chunks, and once more in
            // another form, with no line end after it.
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: (call) => {
                    call.stderr.write('fatal: unable to access \'https://someone:ghp_');
                    call.stderr.write('secret@github.com/example/my-site.git/\': timed out\n');
                    call.stderr.write('hint: https://someone:ghp_secret@github.com/example/other');

                    return { exitCode: 128 };
                },
                [LS_REMOTE]: { exitCode: 128 },
            });

            const error = await catchAsyncError(() => assertPushed({ ...options, originUrl, stderr, runProcess }));
            const printed = stderr.chunks.join('');

            assertEqual('GitFetchFailedError', error?.name);
            assertEqual(
                'fatal: unable to access \'https://***@github.com/example/my-site.git/\': timed out\n'
                + 'hint: https://***@github.com/example/other',
                printed,
            );
            assert(!printed.includes('ghp_secret') && !printed.includes('someone'), printed);
            assert(!error.message.includes('ghp_secret') && !error.message.includes('github.com'), error.message);
        });

        it('keeps the password of an ssh URL out, and its user name in', async () => {
            const stderr = captureOutput();
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                [FETCH_BRANCH]: { writeStderr: 'From ssh://git:hunter2@example.com/my-site\n' },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 0 },
            });

            await assertPushed({ ...options, originUrl: 'ssh://git:hunter2@example.com/my-site', stderr, runProcess });

            assertEqual('From ssh://git:***@example.com/my-site\n', stderr.chunks.join(''));
        });

        it('passes what a fetch prints through when the origin URL holds no credentials', async () => {
            for (const originUrl of [ undefined, 'git@github.com:example/my-site.git', 'https://github.com/example/my-site.git' ]) {
                const stderr = captureOutput();
                const runProcess = makeGit({
                    [HEAD_ON_LOCAL_REF]: { exitCode: 1 },
                    [FETCH_BRANCH]: { writeStderr: 'From https://github.com/example/my-site\n * branch main -> FETCH_HEAD' },
                    [HEAD_ON_FETCH_HEAD]: { exitCode: 0 },
                });

                // eslint-disable-next-line no-await-in-loop
                await assertPushed({ ...options, originUrl, stderr, runProcess });

                assertEqual('From https://github.com/example/my-site\n * branch main -> FETCH_HEAD', stderr.chunks.join(''));
            }
        });

        it('throws a defect when git cannot compare after a fetch that worked', async () => {
            const runProcess = makeGit({
                [HEAD_ON_LOCAL_REF]: { exitCode: 128 },
                [FETCH_BRANCH]: { exitCode: 0 },
                [HEAD_ON_FETCH_HEAD]: { exitCode: 128 },
            });

            const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

            assertEqual('Error', error?.name);
            assertMatches('FETCH_HEAD exited with code 128 after a fetch', error.message);
        });

        it('throws a defect for an exit code git should not give', async () => {
            const runProcess = makeGit({ [HEAD_ON_LOCAL_REF]: { exitCode: 2 } });

            const error = await catchAsyncError(() => assertPushed({ ...options, runProcess }));

            assertEqual('Error', error?.name);
            assertEqual(`git ${ HEAD_ON_LOCAL_REF } exited with code 2.`, error.message);
        });

        it('refuses with GitNotReady when git is not installed', async () => {
            const runProcess = makeGit({ [HEAD_ON_LOCAL_REF]: { notFound: true } });

            assertEqual('GitNotReady', (await catchAsyncError(() => assertPushed({ ...options, runProcess })))?.code);
        });

        it('runs nothing for a branch git could read as an option or as two arguments', async () => {
            const branches = [ '--upload-pack=touch /tmp/x', '-f', 'a b', 'a\tb', 'a\nb', 'a\u0000b', 'a\u007fb', 'a b', '', null, undefined, 7 ];

            for (const branch of branches) {
                const runProcess = makeGit({});

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => assertPushed({ ...options, branch, runProcess }));

                assertEqual('AssertionError', error?.name, `branch ${ JSON.stringify(branch) }`);
                assertEqual(0, runProcess.calls.length);
            }
        });

        it('runs nothing for a head that is not a commit id', async () => {
            for (const head of [ 'HEAD', '--all', HEAD.toUpperCase(), HEAD.slice(1), `${ HEAD }\n`, null ]) {
                const runProcess = makeGit({});

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => assertPushed({ ...options, head, runProcess }));

                assertEqual('AssertionError', error?.name, `head ${ JSON.stringify(head) }`);
                assertEqual(0, runProcess.calls.length);
            }
        });
    });

    describe('containsCommit()', ({ describe, it }) => {
        const options = { directory: DIRECTORY, commit: LIVE, head: HEAD, branch: BRANCH, env: {} };

        it('says yes for the commit itself, with no git call', async () => {
            const runProcess = makeGit({});

            const result = await containsCommit({ ...options, commit: HEAD, runProcess });

            assertEqual(JSON.stringify({ contained: true, fetched: false }), JSON.stringify(result));
            assertEqual(0, runProcess.calls.length);
        });

        it('says yes on the local history alone, with no fetch', async () => {
            const runProcess = makeGit({ [LIVE_IN_HEAD]: { exitCode: 0 } });

            const result = await containsCommit({ ...options, runProcess });

            assertEqual(JSON.stringify({ contained: true, fetched: false }), JSON.stringify(result));
            assertEqual(LIVE_IN_HEAD, listCommands(runProcess).join('\n'));
        });

        it('requires commit ids and a safe branch, and runs nothing without them', async () => {
            const bad = [
                { commit: 'main' },
                { commit: '--all' },
                { commit: LIVE.toUpperCase() },
                { head: 'HEAD' },
                { branch: '--unshallow' },
                { branch: 'a b' },
                { directory: '' },
            ];

            for (const override of bad) {
                const runProcess = makeGit({});

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => containsCommit({ ...options, ...override, runProcess }));

                assertEqual('AssertionError', error?.name, JSON.stringify(override));
                assertEqual(0, runProcess.calls.length);
            }
        });

        describe('in a complete repository', ({ it }) => {
            const complete = { [IS_SHALLOW]: { stdoutText: 'false\n' } };

            it('takes git\'s no as the answer, with no fetch', async () => {
                const runProcess = makeGit({ ...complete, [LIVE_IN_HEAD]: { exitCode: 1 } });

                const result = await containsCommit({ ...options, runProcess });

                assertEqual(JSON.stringify({ contained: false, fetched: false }), JSON.stringify(result));
                assertEqual([ LIVE_IN_HEAD, IS_SHALLOW ].join('\n'), listCommands(runProcess).join('\n'));
            });

            it('fetches the branch once for a commit the clone lacks, and asks again', async () => {
                const runProcess = makeGit({
                    ...complete,
                    [LIVE_IN_HEAD]: [ { exitCode: 128 }, { exitCode: 0 } ],
                    [FETCH_BRANCH]: { exitCode: 0 },
                });

                const result = await containsCommit({ ...options, runProcess });

                assertEqual(JSON.stringify({ contained: true, fetched: true }), JSON.stringify(result));
                assertEqual([ LIVE_IN_HEAD, IS_SHALLOW, FETCH_BRANCH, LIVE_IN_HEAD ].join('\n'), listCommands(runProcess).join('\n'));
            });

            it('says no when the commit is still not contained, or still absent, after the fetch', async () => {
                for (const exitCode of [ 1, 128 ]) {
                    const runProcess = makeGit({
                        ...complete,
                        [LIVE_IN_HEAD]: [ { exitCode: 128 }, { exitCode } ],
                        [FETCH_BRANCH]: { exitCode: 0 },
                    });

                    // eslint-disable-next-line no-await-in-loop
                    const result = await containsCommit({ ...options, runProcess });

                    assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result));
                    assertEqual(FETCH_BRANCH, listFetches(runProcess).join('\n'));
                }
            });

            it('reports a failed fetch as a failed fetch, never as a no', async () => {
                const stderr = captureOutput();
                const runProcess = makeGit({
                    ...complete,
                    [LIVE_IN_HEAD]: { exitCode: 128 },
                    [FETCH_BRANCH]: { exitCode: 128, writeStderr: 'fatal: no route to host\n' },
                });

                const error = await catchAsyncError(() => containsCommit({ ...options, stderr, runProcess }));

                assertEqual('GitFetchFailedError', error?.name);
                assertEqual('fatal: no route to host\n', stderr.chunks.join(''));
            });

            it('fetches with prompts turned off', async () => {
                const runProcess = makeGit({
                    ...complete,
                    [LIVE_IN_HEAD]: [ { exitCode: 128 }, { exitCode: 0 } ],
                    [FETCH_BRANCH]: { exitCode: 0 },
                });

                await containsCommit({ ...options, runProcess });

                const fetchCall = runProcess.calls.find(({ args }) => args[0] === 'fetch');

                assertEqual('0', fetchCall.env.GIT_TERMINAL_PROMPT);
                assertEqual('ssh -o BatchMode=yes', fetchCall.env.GIT_SSH_COMMAND);
            });

            it('throws a defect for an exit code git should not give', async () => {
                const runProcess = makeGit({ ...complete, [LIVE_IN_HEAD]: { exitCode: 129 } });

                const error = await catchAsyncError(() => containsCommit({ ...options, runProcess }));

                assertEqual('Error', error?.name);
                assertEqual(`git ${ LIVE_IN_HEAD } exited with code 129.`, error.message);
            });
        });

        describe('in a shallow repository', ({ it }) => {
            it('trusts a yes with no fetch, and never reads the shallowness', async () => {
                const runProcess = makeShallowGit({ yesAfter: 0 });

                const result = await containsCommit({ ...options, runProcess });

                assertEqual(JSON.stringify({ contained: true, fetched: false }), JSON.stringify(result));
                assertEqual(LIVE_IN_HEAD, listCommands(runProcess).join('\n'));
            });

            it('asks both ways before any fetch, and takes a commit ahead of the head as a definite no', async () => {
                const runProcess = makeShallowGit({ aheadAfter: 0 });

                const result = await containsCommit({ ...options, runProcess });

                assertEqual(JSON.stringify({ contained: false, fetched: false }), JSON.stringify(result));
                assertEqual([ LIVE_IN_HEAD, IS_SHALLOW, HEAD_IN_LIVE ].join('\n'), listCommands(runProcess).join('\n'));
            });

            it('never trusts a no: it fetches the branch, then deeper, then everything, until a yes', async () => {
                for (let count = 1; count <= SHALLOW_FETCHES.length; count += 1) {
                    for (const unknown of [ 1, 128 ]) {
                        const runProcess = makeShallowGit({ yesAfter: count, unknown });

                        // eslint-disable-next-line no-await-in-loop
                        const result = await containsCommit({ ...options, runProcess });

                        assertEqual(JSON.stringify({ contained: true, fetched: true }), JSON.stringify(result), `after ${ count } fetches`);
                        assertEqual(SHALLOW_FETCHES.slice(0, count).join('\n'), listFetches(runProcess).join('\n'));
                    }
                }
            });

            it('stops at a definite no after the branch fetch and after each deepening, fetching nothing more', async () => {
                // Not after --unshallow: that is the next test.
                for (let count = 1; count < SHALLOW_FETCHES.length; count += 1) {
                    const runProcess = makeShallowGit({ aheadAfter: count });

                    // eslint-disable-next-line no-await-in-loop
                    const result = await containsCommit({ ...options, runProcess });

                    assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result), `after ${ count } fetches`);
                    assertEqual(SHALLOW_FETCHES.slice(0, count).join('\n'), listFetches(runProcess).join('\n'));
                    assertEqual(HEAD_IN_LIVE, listCommands(runProcess).at(-1));
                }
            });

            it('says no after the whole history is in and neither way says yes', async () => {
                for (const unknown of [ 1, 128 ]) {
                    const runProcess = makeShallowGit({ unknown });

                    // eslint-disable-next-line no-await-in-loop
                    const result = await containsCommit({ ...options, runProcess });

                    assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result));
                    assertEqual(SHALLOW_FETCHES.join('\n'), listFetches(runProcess).join('\n'));
                }
            });

            it('asks in the documented order around each fetch', async () => {
                const runProcess = makeShallowGit({ yesAfter: 2 });

                await containsCommit({ ...options, runProcess });

                assertEqual(
                    [
                        LIVE_IN_HEAD,
                        IS_SHALLOW,
                        HEAD_IN_LIVE,
                        SHALLOW_FETCHES[0],
                        LIVE_IN_HEAD,
                        HEAD_IN_LIVE,
                        IS_SHALLOW,
                        SHALLOW_FETCHES[1],
                        LIVE_IN_HEAD,
                    ].join('\n'),
                    listCommands(runProcess).join('\n'),
                );
            });

            it('takes a no as the answer once a deepening made the history complete, and never unshallows', async () => {
                for (let count = 1; count < SHALLOW_FETCHES.length; count += 1) {
                    const runProcess = makeShallowGit({ completeAfter: count });

                    // eslint-disable-next-line no-await-in-loop
                    const result = await containsCommit({ ...options, runProcess });

                    assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result), `after ${ count } fetches`);
                    assertEqual(SHALLOW_FETCHES.slice(0, count).join('\n'), listFetches(runProcess).join('\n'));
                    assert(!listFetches(runProcess).includes(UNSHALLOW), 'no --unshallow on a complete repository');
                }
            });

            it('reports a fetch that fails, at any step, as a failed fetch, and fetches nothing more', async () => {
                for (let count = 1; count <= SHALLOW_FETCHES.length; count += 1) {
                    const runProcess = makeShallowGit({ failAt: count });

                    // eslint-disable-next-line no-await-in-loop
                    const error = await catchAsyncError(() => containsCommit({ ...options, runProcess }));

                    assertEqual('GitFetchFailedError', error?.name, `fetch ${ count }`);
                    assertEqual(SHALLOW_FETCHES.slice(0, count).join('\n'), listFetches(runProcess).join('\n'));
                }
            });

            it('reads the ssh command once for every fetch of the loop', async () => {
                const runProcess = makeShallowGit();

                await containsCommit({ ...options, runProcess });

                assertEqual(1, runProcess.calls.filter(({ args }) => args.join(' ') === SSH_CONFIG).length);
                assert(runProcess.calls.filter(({ args }) => args[0] === 'fetch').every(({ env }) => env.GIT_TERMINAL_PROMPT === '0'), 'every fetch');
            });
        });
    });

    describe('listTree()', ({ it }) => {
        const LS_TREE = `ls-tree -r -z ${ HEAD }`;

        it('resolves the bytes git printed, undecoded', async () => {
            const bytes = Uint8Array.of(0x31, 0x30, 0x30, 0xff, 0x00);
            const runProcess = makeGit({ [LS_TREE]: { stdoutBytes: bytes } });

            const result = await listTree({ directory: DIRECTORY, commit: HEAD, runProcess });

            assert(result === bytes, 'the same bytes');
            assertEqual(LS_TREE, listCommands(runProcess).join('\n'));
            assertEqual(true, runProcess.calls[0].captureStdoutBytes);
            assertEqual(false, runProcess.calls[0].captureStdout);
            assertEqual(DIRECTORY, runProcess.calls[0].cwd);
        });

        it('throws a defect when git cannot list the commit', async () => {
            const runProcess = makeGit({ [LS_TREE]: { exitCode: 128 } });

            const error = await catchAsyncError(() => listTree({ directory: DIRECTORY, commit: HEAD, runProcess }));

            assertEqual('Error', error?.name);
            assertEqual(`git ${ LS_TREE } exited with code 128.`, error.message);
        });

        it('runs nothing for a commit that is not an id', async () => {
            const runProcess = makeGit({});

            const error = await catchAsyncError(() => listTree({ directory: DIRECTORY, commit: '--name-only', runProcess }));

            assertEqual('AssertionError', error?.name);
            assertEqual(0, runProcess.calls.length);
        });
    });

    describe('every function', ({ it }) => {
        it('runs only commands that read, and fetch', async () => {
            const allowed = [ 'rev-parse', 'status', 'merge-base', 'fetch', 'ls-remote', 'ls-tree', 'remote', 'branch', 'config' ];
            const runProcess = createFakeRunProcess(({ args }) => {
                const key = args.join(' ');

                if (key === 'rev-parse --show-prefix') {
                    return { stdoutText: '\n' };
                }

                if (key === 'rev-parse --verify --quiet HEAD') {
                    return { stdoutText: `${ HEAD }\n` };
                }

                if (key === IS_SHALLOW) {
                    return { stdoutText: 'true\n' };
                }

                if (args[0] === 'merge-base') {
                    return { exitCode: 1 };
                }

                if (args[0] === 'ls-tree') {
                    return { stdoutBytes: new Uint8Array(0) };
                }

                return { stdoutText: 'text\n' };
            });

            const shared = { directory: DIRECTORY, env: {}, runProcess };

            await describeRepository(shared);
            await catchAsyncError(() => assertCleanWorkingTree(shared));
            await catchAsyncError(() => assertPushed({ ...shared, head: HEAD, branch: BRANCH }));
            await containsCommit({ ...shared, commit: LIVE, head: HEAD, branch: BRANCH });
            await listTree({ ...shared, commit: HEAD });

            const subcommands = [ ...new Set(runProcess.calls.map(({ args }) => args[0])) ];

            assert(subcommands.length >= 7, subcommands.join(','));
            assertEqual('', subcommands.filter((name) => !allowed.includes(name)).join(','));

            // The listing commands of `remote` and `branch`, never one that writes.
            for (const { args } of runProcess.calls) {
                assert(args[0] !== 'remote' || args[1] === 'get-url', args.join(' '));
                assert(args[0] !== 'branch' || args[1] === '--show-current', args.join(' '));
                assert(args[0] !== 'config' || args[1] === '--get', args.join(' '));
            }
        });
    });
});
