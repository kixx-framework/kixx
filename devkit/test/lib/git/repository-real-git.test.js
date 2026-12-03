import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    assertCleanWorkingTree,
    assertPushed,
    containsCommit,
    describeRepository,
    listTree,
} from '../../../lib/git/repository.js';
import { runProcess as realRunProcess } from '../../../lib/run-process.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory } from '../../helpers/temporary-project.js';


// The module against the real git binary, in repositories built for each
// test under a temporary directory. Every remote is a file:// URL, so
// nothing here uses the network. These tests pin what git itself does: the
// exit codes of the module's questions, in complete and shallow clones.
const TEST_TIMEOUT = { timeout: 120000 };

const FETCH_BRANCH = 'fetch origin main';
const DEEPEN_50 = 'fetch --deepen=50 origin main';
const DEEPEN_200 = 'fetch --deepen=200 origin main';
const DEEPEN_1000 = 'fetch --deepen=1000 origin main';
const UNSHALLOW = 'fetch --unshallow origin';

// More commits than every deepening step together reaches (1 + 50 + 200 + 1000).
const LONG_HISTORY_LENGTH = 1300;


describe('git/repository, with real git', ({ describe }) => {

    describe('describeRepository()', ({ it }) => {
        it('describes a complete clone and a shallow one', async () => {
            await withFixture(async (fixture) => {
                const complete = await fixture.clone('complete');
                const shallow = await fixture.checkOutLikeActions('shallow', fixture.commits[4]);

                const first = await describeRepository({ directory: complete, runProcess: fixture.createRunner() });
                const second = await describeRepository({ directory: shallow, runProcess: fixture.createRunner() });

                assertEqual(JSON.stringify({ head: fixture.commits[4], isShallow: false, originUrl: fixture.url }), JSON.stringify(first));
                assertEqual(JSON.stringify({ head: fixture.commits[4], isShallow: true, originUrl: fixture.url }), JSON.stringify(second));
            });
        }, TEST_TIMEOUT);

        // Fact 9.
        it('refuses a directory outside a repository, below the top of one, with no commit, and with no origin', async () => {
            await withFixture(async (fixture) => {
                const runProcess = fixture.createRunner();

                const outside = path.join(fixture.directory, 'outside');
                await fsp.mkdir(outside);

                const noRepository = await catchAsyncError(() => describeRepository({ directory: outside, runProcess }));

                assertEqual('UsageError', noRepository?.name);
                assertMatches('is not in a git repository', noRepository.message);
                assertMatches('git said: fatal: not a git repository', noRepository.message);

                const clone = await fixture.clone('clone');
                const below = path.join(clone, 'pages');
                const notTheTop = await catchAsyncError(() => describeRepository({ directory: below, runProcess }));

                assertEqual('UsageError', notTheTop?.name);
                assertMatches(`The project in ${ below } is not the top folder of its git repository, which is ${ clone }.`, notTheTop.message);

                const empty = path.join(fixture.directory, 'empty');
                await fixture.git([ 'init', '--quiet', '--initial-branch=main', empty ]);

                const noCommit = await catchAsyncError(() => describeRepository({ directory: empty, runProcess }));

                assertEqual('UsageError', noCommit?.name);
                assertMatches('has no commit yet', noCommit.message);

                await fixture.git([ 'remote', 'remove', 'origin' ], clone);

                const noOrigin = await catchAsyncError(() => describeRepository({ directory: clone, runProcess }));

                assertEqual('UsageError', noOrigin?.name);
                assertMatches('has no remote named "origin"', noOrigin.message);
            });
        }, TEST_TIMEOUT);
    });

    describe('assertCleanWorkingTree()', ({ it }) => {
        // Facts 7 and 8.
        it('passes a clean tree and one with a git-ignored file, and refuses a modified or an untracked file', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');
                const runProcess = fixture.createRunner();

                await assertCleanWorkingTree({ directory: clone, runProcess });

                // .gitignore lists it, so git status does not.
                await fsp.writeFile(path.join(clone, 'ignored.txt'), 'ignored\n');
                await assertCleanWorkingTree({ directory: clone, runProcess });

                await fsp.writeFile(path.join(clone, 'a.txt'), 'changed\n');
                await fsp.writeFile(path.join(clone, 'new.txt'), 'new\n');

                const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: clone, runProcess }));

                assertEqual('WorkingTreeDirty', error?.code);
                assertEqual(
                    JSON.stringify([ { status: ' M', path: 'a.txt' }, { status: '??', path: 'new.txt' } ]),
                    JSON.stringify(error.data.entries),
                );
                assertMatches('   M a.txt\n  ?? new.txt\n', error.message);
            });
        }, TEST_TIMEOUT);

        it('sees an untracked file even when the user\'s git hides them', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');

                await fixture.git([ 'config', 'status.showUntrackedFiles', 'no' ], clone);
                await fsp.writeFile(path.join(clone, 'new.txt'), 'new\n');

                assertEqual('', await fixture.git([ 'status', '--porcelain' ], clone));

                const error = await catchAsyncError(() => assertCleanWorkingTree({ directory: clone, runProcess: fixture.createRunner() }));

                assertEqual('WorkingTreeDirty', error?.code);
                assertEqual('new.txt', error.data.entries[0].path);
            });
        }, TEST_TIMEOUT);
    });

    describe('assertPushed()', ({ it }) => {
        // Fact 1.
        it('passes a depth-1 checkout made the way actions/checkout makes one, with no fetch', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[4];
                const checkout = await fixture.checkOutLikeActions('checkout', head);
                const runProcess = fixture.createRunner();

                assertEqual('true', await fixture.git([ 'rev-parse', '--is-shallow-repository' ], checkout));
                assertEqual('1', await fixture.git([ 'rev-list', '--count', 'HEAD' ], checkout));

                const result = await assertPushed({ ...fixture.fetchOptions(), directory: checkout, head, branch: 'main', runProcess });

                assertEqual(false, result.fetched);
                assertEqual(`merge-base --is-ancestor ${ head } refs/remotes/origin/main`, runProcess.commands.join('\n'));

                // The other two questions need no history either.
                await assertCleanWorkingTree({ directory: checkout, runProcess });
                assert((await listTree({ directory: checkout, commit: head, runProcess })).length > 0, 'lists the tree');
            });
        }, TEST_TIMEOUT);

        // Fact 7.
        it('refuses a commit that is not pushed, in a complete clone and in a shallow one', async () => {
            await withFixture(async (fixture) => {
                const clones = [
                    await fixture.clone('complete'),
                    await fixture.checkOutLikeActions('shallow', fixture.commits[4]),
                ];

                for (const clone of clones) {
                    // eslint-disable-next-line no-await-in-loop
                    const head = await fixture.commit(clone, 'local.txt');
                    const before = await fixture.snapshot(clone);
                    const runProcess = fixture.createRunner();

                    // eslint-disable-next-line no-await-in-loop
                    const error = await catchAsyncError(() => {
                        return assertPushed({ ...fixture.fetchOptions(), directory: clone, head, branch: 'main', runProcess });
                    });

                    assertEqual('CommitNotPushed', error?.code);
                    assertEqual('not-contained', error.data.reason);
                    assertEqual(1, runProcess.fetches.length);
                    assertEqual(before, await fixture.snapshot(clone));
                }
            });
        }, TEST_TIMEOUT);

        // Fact 6.
        it('passes a shallow checkout that origin has moved ahead of, after one fetch that leaves it shallow', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[2];
                const checkout = await fixture.checkOutLikeActions('checkout', head);

                // The local ref is not there to answer: fact 2.
                await fixture.git([ 'update-ref', '-d', 'refs/remotes/origin/main' ], checkout);
                assertEqual(128, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', head, 'refs/remotes/origin/main' ], checkout));

                const runProcess = fixture.createRunner();
                const result = await assertPushed({ ...fixture.fetchOptions(), directory: checkout, head, branch: 'main', runProcess });

                assertEqual(true, result.fetched);
                assertEqual(FETCH_BRANCH, runProcess.fetches.join('\n'));
                assertEqual('true', await fixture.git([ 'rev-parse', '--is-shallow-repository' ], checkout));
            });
        }, TEST_TIMEOUT);

        // Fact 10.
        it('tells a branch origin lacks from a fetch that failed', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');
                const head = fixture.commits[4];
                const stderr = captureOutput();

                const missing = await catchAsyncError(() => {
                    return assertPushed({
                        ...fixture.fetchOptions(),
                        directory: clone,
                        head,
                        branch: 'staging',
                        stderr,
                        runProcess: fixture.createRunner(),
                    });
                });

                assertEqual('CommitNotPushed', missing?.code);
                assertEqual('branch-missing', missing.data.reason);
                assertMatches('git push -u origin staging', missing.message);
                assertMatches('couldn\'t find remote ref staging', stderr.chunks.join(''));

                // A branch whose name ends another's is still missing.
                await fixture.git([ 'push', '--quiet', 'origin', 'main:refs/heads/feature/staging' ], clone);

                const stillMissing = await catchAsyncError(() => {
                    return assertPushed({ ...fixture.fetchOptions(), directory: clone, head, branch: 'staging', runProcess: fixture.createRunner() });
                });

                assertEqual('branch-missing', stillMissing?.data?.reason);

                // A remote that is not there at all.
                const unpushed = await fixture.commit(clone, 'local.txt');
                await fixture.git([ 'remote', 'set-url', 'origin', pathToFileURL(path.join(fixture.directory, 'gone.git')).href ], clone);

                const failed = await catchAsyncError(() => {
                    return assertPushed({ ...fixture.fetchOptions(), directory: clone, head: unpushed, branch: 'main', runProcess: fixture.createRunner() });
                });

                assertEqual('GitFetchFailedError', failed?.name);
                assertEqual('GitFetchFailedError', failed.code);
            });
        }, TEST_TIMEOUT);
    });

    describe('containsCommit()', ({ it }) => {
        it('says yes from the local history of a complete clone, with no fetch', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');
                const runProcess = fixture.createRunner();

                const result = await containsCommit({
                    ...fixture.fetchOptions(),
                    directory: clone,
                    commit: fixture.commits[1],
                    head: fixture.commits[4],
                    branch: 'main',
                    runProcess,
                });

                assertEqual(JSON.stringify({ contained: true, fetched: false }), JSON.stringify(result));
                assertEqual(0, runProcess.fetches.length);
            });
        }, TEST_TIMEOUT);

        // Facts 2 and 7.
        it('finds a live commit a complete clone never fetched, and says the head does not contain it', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');
                const head = fixture.commits[4];
                const live = await fixture.commit(fixture.seed, 'newer.txt');

                await fixture.git([ 'push', '--quiet', 'origin', 'main' ], fixture.seed);

                // git cannot tell: it does not have the commit.
                assertEqual(128, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], clone));

                const before = await fixture.snapshot(clone);
                const runProcess = fixture.createRunner();
                const result = await containsCommit({ ...fixture.fetchOptions(), directory: clone, commit: live, head, branch: 'main', runProcess });

                assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result));
                assertEqual(FETCH_BRANCH, runProcess.fetches.join('\n'));
                assertEqual(1, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], clone));
                assertEqual(before, await fixture.snapshot(clone));
            });
        }, TEST_TIMEOUT);

        // Facts 3 and 4: the trap.
        it('never takes a shallow clone\'s no for an answer: it deepens until git can say yes', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[4];
                const live = fixture.commits[1];
                const checkout = await fixture.checkOutLikeActions('checkout', head);

                assertEqual(128, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], checkout));

                // The trap: with the commit fetched by its id, git says no,
                // though the head contains it. The history in between is missing.
                await fixture.git([ 'fetch', '--quiet', '--depth=1', 'origin', live ], checkout);
                assertEqual(1, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], checkout));

                const before = await fixture.snapshot(checkout);
                const runProcess = fixture.createRunner();
                const result = await containsCommit({ ...fixture.fetchOptions(), directory: checkout, commit: live, head, branch: 'main', runProcess });

                assertEqual(JSON.stringify({ contained: true, fetched: true }), JSON.stringify(result));
                assertEqual([ FETCH_BRANCH, DEEPEN_50 ].join('\n'), runProcess.fetches.join('\n'));
                assertEqual(before, await fixture.snapshot(checkout));
            });
        }, TEST_TIMEOUT);

        // Fact 11, and the first half of fact 5.
        it('says no after one fetch, with no deepening, for a live commit ahead of a depth-1 head', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[2];

                // The branch head, and a commit between the head and it.
                for (const live of [ fixture.commits[4], fixture.commits[3] ]) {
                    // eslint-disable-next-line no-await-in-loop
                    const checkout = await fixture.checkOutLikeActions(`checkout-${ live.slice(0, 8) }`, head);

                    // eslint-disable-next-line no-await-in-loop
                    assertEqual(128, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], checkout));

                    const runProcess = fixture.createRunner();

                    // eslint-disable-next-line no-await-in-loop
                    const result = await containsCommit({ ...fixture.fetchOptions(), directory: checkout, commit: live, head, branch: 'main', runProcess });

                    assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(result));
                    assertEqual(FETCH_BRANCH, runProcess.fetches.join('\n'));

                    // eslint-disable-next-line no-await-in-loop
                    assertEqual('true', await fixture.git([ 'rev-parse', '--is-shallow-repository' ], checkout));

                    // git's own answers after that fetch, each way.
                    // eslint-disable-next-line no-await-in-loop
                    assertEqual(0, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', head, live ], checkout));
                    // eslint-disable-next-line no-await-in-loop
                    assertEqual(1, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], checkout));
                }
            });
        }, TEST_TIMEOUT);

        // Fact 11: a commit on a branch that was never merged.
        it('says no for a commit the branch never contained, in a complete clone and in a shallow one', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[4];
                const live = fixture.sideCommit;

                // It has the side branch, so git says no at once.
                const complete = await fixture.clone('complete');
                const completeRunner = fixture.createRunner();
                const first = await containsCommit({ ...fixture.fetchOptions(), directory: complete, commit: live, head, branch: 'main', runProcess: completeRunner });

                assertEqual(JSON.stringify({ contained: false, fetched: false }), JSON.stringify(first));

                // It has only main, so the commit stays absent after the fetch.
                const single = await fixture.clone('single', [ '--single-branch', '--branch', 'main' ]);
                const singleRunner = fixture.createRunner();
                const second = await containsCommit({ ...fixture.fetchOptions(), directory: single, commit: live, head, branch: 'main', runProcess: singleRunner });

                assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(second));
                assertEqual(FETCH_BRANCH, singleRunner.fetches.join('\n'));
                assertEqual(128, await fixture.exitCodeOf([ 'merge-base', '--is-ancestor', live, head ], single));

                // Deepening by 50 reaches the first commit of this short
                // history, and the no is then the answer.
                const shallow = await fixture.checkOutLikeActions('shallow', head);
                const shallowRunner = fixture.createRunner();
                const third = await containsCommit({ ...fixture.fetchOptions(), directory: shallow, commit: live, head, branch: 'main', runProcess: shallowRunner });

                assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(third));
                assertEqual([ FETCH_BRANCH, DEEPEN_50 ].join('\n'), shallowRunner.fetches.join('\n'));
                assertEqual('false', await fixture.git([ 'rev-parse', '--is-shallow-repository' ], shallow));
            });
        }, TEST_TIMEOUT);

        // Facts 4 and 5, on a history longer than every deepening reaches.
        it('fetches the whole of a long history before it answers', async () => {
            await withFixture(async (fixture) => {
                const { first, last } = await fixture.pushLongHistory(LONG_HISTORY_LENGTH);

                const steps = [ FETCH_BRANCH, DEEPEN_50, DEEPEN_200, DEEPEN_1000, UNSHALLOW ].join('\n');

                // The first commit is contained, and only the whole history shows it.
                const yes = await fixture.checkOutLikeActions('yes', last, 'long');
                const before = await fixture.snapshot(yes);
                const yesRunner = fixture.createRunner();
                const contained = await containsCommit({ ...fixture.fetchOptions(), directory: yes, commit: first, head: last, branch: 'long', runProcess: yesRunner });

                assertEqual(JSON.stringify({ contained: true, fetched: true }), JSON.stringify(contained));
                assertEqual(before, await fixture.snapshot(yes));
                assertEqual(steps.replaceAll('main', 'long'), yesRunner.fetches.join('\n'));
                assertEqual('false', await fixture.git([ 'rev-parse', '--is-shallow-repository' ], yes));

                // --unshallow fails on the repository it just completed.
                assertEqual(128, await fixture.exitCodeOf([ 'fetch', '--unshallow', 'origin' ], yes));

                // A commit of another branch is not, and only the whole history shows that.
                const no = await fixture.checkOutLikeActions('no', last, 'long');
                const noRunner = fixture.createRunner();
                const absent = await containsCommit({ ...fixture.fetchOptions(), directory: no, commit: fixture.sideCommit, head: last, branch: 'long', runProcess: noRunner });

                assertEqual(JSON.stringify({ contained: false, fetched: true }), JSON.stringify(absent));
                assertEqual(steps.replaceAll('main', 'long'), noRunner.fetches.join('\n'));
            });
        }, TEST_TIMEOUT);

        it('reports a remote that is gone as a failed fetch, never as a no', async () => {
            await withFixture(async (fixture) => {
                const head = fixture.commits[4];
                const checkout = await fixture.checkOutLikeActions('checkout', head);

                await fixture.git([ 'remote', 'set-url', 'origin', pathToFileURL(path.join(fixture.directory, 'gone.git')).href ], checkout);

                const error = await catchAsyncError(() => {
                    return containsCommit({
                        ...fixture.fetchOptions(),
                        directory: checkout,
                        commit: fixture.commits[1],
                        head,
                        branch: 'main',
                        runProcess: fixture.createRunner(),
                    });
                });

                assertEqual('GitFetchFailedError', error?.name);
            });
        }, TEST_TIMEOUT);
    });

    describe('listTree()', ({ it }) => {
        it('returns a path that is not ASCII as its exact UTF-8 bytes', async () => {
            await withFixture(async (fixture) => {
                const clone = await fixture.clone('clone');
                const bytes = await listTree({ directory: clone, commit: fixture.commits[4], runProcess: fixture.createRunner() });

                assert(bytes instanceof Uint8Array, 'a Uint8Array');

                // Without -z git would print "pages/\303\251t\303\251/page.json".
                const records = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0');
                const record = records.find((text) => text.endsWith('\tpages/été/page.json'));

                assertMatches(/^100644 blob [0-9a-f]{40}\tpages\/été\/page\.json$/, record);
                assertEqual('', records.at(-1), 'every record ends with a NUL');

                const expected = new TextEncoder().encode('\tpages/été/page.json\0');
                const found = findBytes(bytes, expected);

                assert(found !== -1, 'holds the path\'s UTF-8 bytes');
                assertEqual('195,169,116,195,169', Array.from(bytes.subarray(found + 7, found + 12)).join(','));
            });
        }, TEST_TIMEOUT);
    });
});


// A bare repository to be `origin`, and a clone to push to it from. `main`
// holds five commits. `side` leaves `main` at the second and is never merged.
async function withFixture(fn) {
    return await withTemporaryDirectory(async (directory) => {
        const env = await createGitEnvironment(directory);
        const git = (args, cwd = directory, input) => runGit(args, cwd, env, input);

        const remote = path.join(directory, 'remote.git');
        const seed = path.join(directory, 'seed');
        const url = pathToFileURL(remote).href;

        await git([ 'init', '--quiet', '--bare', '--initial-branch=main', remote ]);

        // What a hosting service allows: a fetch of any commit by its id.
        await git([ 'config', 'uploadpack.allowAnySHA1InWant', 'true' ], remote);

        await git([ 'init', '--quiet', '--initial-branch=main', seed ]);
        await git([ 'remote', 'add', 'origin', url ], seed);

        const commit = async (repository, filename) => {
            await fsp.mkdir(path.dirname(path.join(repository, filename)), { recursive: true });
            await fsp.writeFile(path.join(repository, filename), `${ filename }\n`);
            await git([ 'add', '-A' ], repository);
            await git([ 'commit', '--quiet', '-m', `Add ${ filename }` ], repository);

            return await git([ 'rev-parse', 'HEAD' ], repository);
        };

        await fsp.writeFile(path.join(seed, '.gitignore'), 'ignored.txt\n');
        await fsp.mkdir(path.join(seed, 'pages', 'été'), { recursive: true });
        await fsp.writeFile(path.join(seed, 'pages', 'été', 'page.json'), '{}\n');

        const commits = [ await commit(seed, 'a.txt'), await commit(seed, 'b.txt') ];

        await git([ 'switch', '--quiet', '-c', 'side' ], seed);
        const sideCommit = await commit(seed, 'side.txt');
        await git([ 'switch', '--quiet', 'main' ], seed);

        commits.push(await commit(seed, 'c.txt'), await commit(seed, 'd.txt'), await commit(seed, 'e.txt'));

        await git([ 'push', '--quiet', 'origin', 'main', 'side' ], seed);

        const fixture = {
            directory,
            url,
            seed,
            commits,
            sideCommit,
            git,
            commit,

            async clone(name, args = []) {
                const clone = path.join(directory, name);

                await git([ 'clone', '--quiet', ...args, url, clone ]);

                return clone;
            },

            // The commands actions/checkout runs for its default depth of 1.
            async checkOutLikeActions(name, commitId, branch = 'main') {
                const checkout = path.join(directory, name);

                await git([ 'init', '--quiet', '--initial-branch=main', checkout ]);
                await git([ 'remote', 'add', 'origin', url ], checkout);
                await git([
                    'fetch',
                    '--quiet',
                    '--no-tags',
                    '--prune',
                    '--no-recurse-submodules',
                    '--depth=1',
                    'origin',
                    `+${ commitId }:refs/remotes/origin/${ branch }`,
                ], checkout);
                await git([ 'checkout', '--quiet', '--force', '-B', branch, `refs/remotes/origin/${ branch }` ], checkout);

                return checkout;
            },

            // Writes a branch `long` of `length` commits straight into the
            // remote, in one process.
            async pushLongHistory(length) {
                const lines = [];

                for (let index = 1; index <= length; index += 1) {
                    lines.push(
                        'commit refs/heads/long',
                        `mark :${ index }`,
                        `committer Kixx Test <test@kixx.invalid> ${ 1700000000 + index } +0000`,
                        'data 5',
                        'long',
                    );

                    if (index > 1) {
                        lines.push(`from :${ index - 1 }`);
                    }

                    lines.push(`M 100644 inline n.txt\ndata ${ String(index).length }\n${ index }`, '');
                }

                await git([ 'fast-import', '--quiet' ], remote, `${ lines.join('\n') }\n`);

                return {
                    first: await git([ 'rev-list', '--max-parents=0', 'long' ], remote),
                    last: await git([ 'rev-parse', 'long' ], remote),
                };
            },

            // What a function under test must never change.
            async snapshot(repository) {
                return [
                    await git([ 'rev-parse', 'HEAD' ], repository),
                    await git([ 'for-each-ref', 'refs/heads' ], repository),
                    await git([ 'status', '--porcelain' ], repository),
                    await git([ 'write-tree' ], repository),
                ].join('\n--\n');
            },

            async exitCodeOf(args, cwd) {
                const result = await realRunProcess({ command: 'git', args, cwd, env, captureStdout: true });

                return result.exitCode;
            },

            // The real runProcess() in the test's git environment, recording
            // what it ran.
            createRunner() {
                const commands = [];

                const runProcess = (call) => {
                    commands.push(call.args.join(' '));

                    return realRunProcess({ ...call, env: call.env ?? env });
                };

                runProcess.commands = commands;

                Object.defineProperty(runProcess, 'fetches', {
                    get: () => commands.filter((command) => command.startsWith('fetch ')),
                });

                return runProcess;
            },

            fetchOptions() {
                return { env, originUrl: url, stderr: captureOutput() };
            },
        };

        return await fn(fixture);
    });
}

// A commit identity of the test's own (a CI runner has none), and no system
// or user config, so the result doesn't depend on the machine. No git here
// tidies a repository in the background after a fetch: that process would
// still be writing while the test removes its directory.
async function createGitEnvironment(directory) {
    const globalConfig = path.join(directory, 'gitconfig');

    await fsp.writeFile(globalConfig, '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');

    return {
        ...process.env,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Kixx Test',
        GIT_AUTHOR_EMAIL: 'test@kixx.invalid',
        GIT_COMMITTER_NAME: 'Kixx Test',
        GIT_COMMITTER_EMAIL: 'test@kixx.invalid',
    };
}

// Runs git to set a test up, and resolves its trimmed stdout.
function runGit(args, cwd, env, input) {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, { cwd, env, stdio: [ 'pipe', 'pipe', 'pipe' ] });
        let stdout = '';
        let stderr = '';

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (text) => {
            stdout += text;
        });
        child.stderr.on('data', (text) => {
            stderr += text;
        });

        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) {
                resolve(stdout.trim());
            } else {
                reject(new Error(`git ${ args.join(' ') } exited with code ${ code }: ${ stderr }`));
            }
        });

        child.stdin.end(input ?? '');
    });
}

function findBytes(bytes, part) {
    for (let start = 0; start <= bytes.length - part.length; start += 1) {
        if (part.every((byte, index) => bytes[start + index] === byte)) {
            return start;
        }
    }

    return -1;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
