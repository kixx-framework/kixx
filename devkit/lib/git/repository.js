/**
 * What a publish asks of the project's git repository: where `HEAD` is,
 * whether the working tree is clean, whether a commit is pushed, whether it
 * contains another commit, and what its tree holds.
 *
 * Every function reads local refs first and fetches only when the clone
 * cannot answer, so a depth-1 checkout works and the usual run makes no
 * network call. A fetch may add history and move `origin/<branch>`. Nothing
 * here changes the working tree, the index, or a local branch.
 *
 * An exit code of git is data: 0 and 1 are answers, and 128 means git could
 * not tell (a commit or a ref it does not have). Any other code is a defect.
 *
 * Every function takes `runProcess` (`lib/run-process.js`), so a test drives
 * each path with a fake.
 * @module git/repository
 */

import process from 'node:process';

import { runProcess as defaultRunProcess } from '../run-process.js';
import UsageError from '../usage-error.js';
import { GitNotReadyError } from '../scaffold/errors.js';
import { redactUrl } from '../scaffold/git.js';
import { assert, assertNonEmptyString, isNonEmptyString, isString } from '../vendor/kixx-assert/mod.js';
import { createNoPromptEnv } from './no-prompt-env.js';
import { CommitNotPushedError, GitFetchFailedError, WorkingTreeDirtyError } from './errors.js';


/** How much more history each deepening fetch of a shallow repository asks for. */
export const DEEPEN_STEPS = Object.freeze([ 50, 200, 1000 ]);

// A SHA-1 or a SHA-256 object id, as git prints one in full.
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The scheme and the credentials of a URL: `https://me:token@`.
const URL_USERINFO_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@]*@/i;

const MAX_LISTED_CHANGES = 20;

// Exit codes of `git merge-base --is-ancestor`, besides 0. git also exits
// 128 for anything else it cannot do, such as running outside a repository.
const NOT_ANCESTOR = 1;
const CANNOT_TELL = 128;


/**
 * @typedef {Object} RepositoryDescription
 * @property {string} head - The id of the commit `HEAD` names
 * @property {boolean} isShallow - Whether the repository lacks part of its history
 * @property {string} originUrl - The URL of the git remote `origin`. It may hold credentials: print it only through `redactUrl()`.
 */

/**
 * Describes the repository the project is the top folder of.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {Function} [args.runProcess]
 * @returns {Promise<RepositoryDescription>}
 * @throws {GitNotReadyError} When git is not installed
 * @throws {UsageError} When the directory is not in a repository, is not the top of one, or the repository has no commit or no remote named `origin`
 */
export async function describeRepository(args) {
    const { directory } = args ?? {};

    assertNonEmptyString(directory, 'describeRepository() requires a directory');

    const git = createGit(args);

    // git's own words are kept for this one question: it also refuses a
    // repository it does not trust, and only its message says so.
    const said = [];
    const prefix = await git.probe([ 'rev-parse', '--show-prefix' ], { stderr: { write: (text) => said.push(text) } });

    if (prefix.exitCode === CANNOT_TELL) {
        const reason = said.join('').trim();

        throw new UsageError(
            `The project in ${ directory } is not in a git repository. Run "git init" there, commit, `
            + 'add the git remote "origin" with "git remote add origin <url>", and push.'
            + (reason ? `\ngit said: ${ reason }` : ''),
        );
    }

    expectExitCode(prefix, [ 0 ]);

    if (stripLineEnd(prefix.stdoutText) !== '') {
        const top = await git.probe([ 'rev-parse', '--show-toplevel' ]);

        expectExitCode(top, [ 0 ]);

        throw new UsageError(
            `The project in ${ directory } is not the top folder of its git repository, which is `
            + `${ stripLineEnd(top.stdoutText) }. A Kixx project must be the top folder of its repository.`,
        );
    }

    const head = await git.probe([ 'rev-parse', '--verify', '--quiet', 'HEAD' ]);

    if (head.exitCode === 1) {
        throw new UsageError(`The git repository in ${ directory } has no commit yet. Commit your work first.`);
    }

    expectExitCode(head, [ 0 ]);

    const headId = head.stdoutText.trim();

    if (!OBJECT_ID_PATTERN.test(headId)) {
        throw new Error(`git rev-parse --verify --quiet HEAD printed ${ JSON.stringify(headId) }, which is not a commit id.`);
    }

    const isShallow = await git.isShallow();

    // Older gits exit 128 for a remote that doesn't exist, and newer ones 2.
    const remote = await git.probe([ 'remote', 'get-url', 'origin' ]);
    const originUrl = remote.stdoutText.trim();

    if (remote.exitCode !== 0 || originUrl === '') {
        throw new UsageError(
            `The git repository in ${ directory } has no remote named "origin". Add one with `
            + '"git remote add origin <url>", then push.',
        );
    }

    return { head: headId, isShallow, originUrl };
}

/**
 * Passes when the working tree equals the commit: nothing modified, nothing
 * staged, and nothing untracked. git-ignored files are not seen here.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {Function} [args.runProcess]
 * @returns {Promise<void>}
 * @throws {WorkingTreeDirtyError} With `data.entries`, one `{ status, path }` per line git printed: `status` is its two status letters, and `path` the rest of the line as git wrote it
 */
export async function assertCleanWorkingTree(args) {
    const { directory } = args ?? {};

    assertNonEmptyString(directory, 'assertCleanWorkingTree() requires a directory');

    const git = createGit(args);

    // A user's status.showUntrackedFiles setting must not hide a file.
    const status = await git.probe([ 'status', '--porcelain', '--untracked-files=normal' ]);

    expectExitCode(status, [ 0 ]);

    const lines = status.stdoutText.split('\n').filter((line) => line !== '');

    if (lines.length === 0) {
        return;
    }

    const entries = lines.map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
    const listed = lines.slice(0, MAX_LISTED_CHANGES).map((line) => `  ${ line }`);

    if (lines.length > MAX_LISTED_CHANGES) {
        listed.push(`  ...and ${ lines.length - MAX_LISTED_CHANGES } more.`);
    }

    const hasUntracked = entries.some((entry) => entry.status === '??');

    throw new WorkingTreeDirtyError(
        `The working tree has ${ lines.length === 1 ? '1 change that is' : `${ lines.length } changes that are` } `
        + 'not committed, so the files on disk differ from the commit:\n'
        + `${ listed.join('\n') }\n`
        + 'Commit or stash your changes, then run the command again.'
        + (hasUntracked ? ' Commit the untracked files (??) too, or add them to .gitignore.' : ''),
        { data: { entries } },
    );
}

/**
 * Passes when the commit is on the branch of the git remote `origin`. It
 * asks the local `origin/<branch>` first, and fetches the branch once when
 * that cannot say yes.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {string} args.head - The commit, as `describeRepository()` gave it
 * @param {string} args.branch - The environment's branch
 * @param {string} [args.originUrl] - The URL of `origin`, so credentials in it never reach `stderr`
 * @param {Object<string, string>} [args.env] - The environment to start from; defaults to this process's
 * @param {{write: function(string): *}} [args.stderr] - Receives what a fetch prints
 * @param {Function} [args.runProcess]
 * @returns {Promise<{fetched: boolean}>} Whether the answer needed a fetch
 * @throws {CommitNotPushedError} With `data` `{ branch, head, reason }`; `reason` is `not-contained` or `branch-missing`
 * @throws {GitFetchFailedError} When the fetch failed for another reason than a missing branch
 */
export async function assertPushed(args) {
    const { directory, head, branch } = args ?? {};

    assertNonEmptyString(directory, 'assertPushed() requires a directory');
    assertObjectId(head, 'assertPushed() head');
    assertBranch(branch, 'assertPushed() branch');

    const git = createGit(args);

    if (await git.isAncestor(head, `refs/remotes/origin/${ branch }`) === 0) {
        return { fetched: false };
    }

    // The local ref may be behind, or absent: ask origin.
    if (!await git.fetch([ 'origin', branch ])) {
        // A missing branch and a network failure both fail a fetch with 128.
        // The pattern is the whole ref, because a short name also matches
        // the end of another branch: "main" matches "feature/main".
        const listed = await git.probeRemote([ 'ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${ branch }` ]);

        if (listed.exitCode === 2) {
            throw new CommitNotPushedError(
                `The git remote "origin" has no branch "${ branch }", which this environment publishes from. `
                + `Create it with "git push -u origin ${ branch }", then run the command again.`
                + await describeOtherBranch(git, branch),
                { data: { branch, head, reason: 'branch-missing' } },
            );
        }

        throw createFetchFailedError(branch);
    }

    const answer = await git.isAncestor(head, 'FETCH_HEAD');

    if (answer === 0) {
        return { fetched: true };
    }

    if (answer === NOT_ANCESTOR) {
        throw new CommitNotPushedError(
            `The commit ${ head.slice(0, 12) } is not on the branch "${ branch }" of the git remote "origin". `
            + `Push it with "git push origin HEAD:${ branch }", then run the command again.`
            + await describeOtherBranch(git, branch),
            { data: { branch, head, reason: 'not-contained' } },
        );
    }

    throw new Error(`git merge-base --is-ancestor ${ head } FETCH_HEAD exited with code ${ answer } after a fetch.`);
}

/**
 * Answers whether `head` contains `commit`: whether `commit` is `head` or
 * one of its ancestors. A "no" is an answer, never an error, so the caller
 * decides what it means.
 *
 * In a shallow repository only a yes can be trusted, in either direction,
 * because a no may only mean the history in between is missing. So it asks
 * both ways, and fetches more history until one says yes: the branch, then
 * deeper, then all of it. A commit that is ahead of `head` is a definite no
 * and costs no more history.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {string} args.commit - The commit that must be contained. Check a value from outside before passing it.
 * @param {string} args.head - The commit that must contain it
 * @param {string} args.branch - The environment's branch, fetched when the clone cannot answer
 * @param {string} [args.originUrl] - The URL of `origin`, so credentials in it never reach `stderr`
 * @param {Object<string, string>} [args.env] - The environment to start from; defaults to this process's
 * @param {{write: function(string): *}} [args.stderr] - Receives what a fetch prints
 * @param {Function} [args.runProcess]
 * @returns {Promise<{contained: boolean, fetched: boolean}>}
 * @throws {GitFetchFailedError} When a fetch failed
 */
export async function containsCommit(args) {
    const { directory, commit, head, branch } = args ?? {};

    assertNonEmptyString(directory, 'containsCommit() requires a directory');
    assertObjectId(commit, 'containsCommit() commit');
    assertObjectId(head, 'containsCommit() head');
    assertBranch(branch, 'containsCommit() branch');

    if (commit === head) {
        return { contained: true, fetched: false };
    }

    const git = createGit(args);
    const answer = await git.isAncestor(commit, head);

    if (answer === 0) {
        return { contained: true, fetched: false };
    }

    if (!await git.isShallow()) {
        if (answer === NOT_ANCESTOR) {
            return { contained: false, fetched: false };
        }

        // The clone has never seen the commit. It may be new on the branch.
        await git.fetchOrThrow([ 'origin', branch ], branch);

        return { contained: await git.isAncestor(commit, head) === 0, fetched: true };
    }

    if (await git.isAncestor(head, commit) === 0) {
        return { contained: false, fetched: false };
    }

    const steps = [
        [ 'origin', branch ],
        ...DEEPEN_STEPS.map((depth) => [ `--deepen=${ depth }`, 'origin', branch ]),
        [ '--unshallow', 'origin' ],
    ];

    for (let index = 0; index < steps.length; index += 1) {
        // A deepening fetch that reached the first commit made the history
        // complete, and then the no it was just given is the answer.
        // --unshallow fails on a complete repository.
        // eslint-disable-next-line no-await-in-loop
        if (index > 0 && !await git.isShallow()) {
            break;
        }

        // eslint-disable-next-line no-await-in-loop
        await git.fetchOrThrow(steps[index], branch);

        // eslint-disable-next-line no-await-in-loop
        if (await git.isAncestor(commit, head) === 0) {
            return { contained: true, fetched: true };
        }

        // eslint-disable-next-line no-await-in-loop
        if (await git.isAncestor(head, commit) === 0) {
            return { contained: false, fetched: true };
        }
    }

    return { contained: false, fetched: true };
}

/**
 * Lists every file of a commit.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {string} args.commit - The commit's id
 * @param {Function} [args.runProcess]
 * @returns {Promise<Uint8Array>} The output of `git ls-tree -r -z`, undecoded: a path need not be UTF-8
 */
export async function listTree(args) {
    const { directory, commit } = args ?? {};

    assertNonEmptyString(directory, 'listTree() requires a directory');
    assertObjectId(commit, 'listTree() commit');

    const git = createGit(args);
    const tree = await git.probe([ 'ls-tree', '-r', '-z', commit ], { captureStdout: false, captureStdoutBytes: true });

    expectExitCode(tree, [ 0 ]);

    return tree.stdoutBytes;
}

// git in one repository, for one call of a function above.
function createGit({ directory, runProcess = defaultRunProcess, env = process.env, stderr, originUrl }) {
    let noPromptEnv = null;

    async function run(gitArgs, options) {
        const result = await runProcess({ command: 'git', args: gitArgs, cwd: directory, ...options });

        if (result.notFound) {
            throw new GitNotReadyError('git was not found. Install git, then run the command again.');
        }

        return { ...result, args: gitArgs };
    }

    async function getNoPromptEnv() {
        noPromptEnv ??= await createNoPromptEnv({ directory, env, runProcess });
        return noPromptEnv;
    }

    const git = {
        // A question answered by an exit code or by stdout. What git says
        // on stderr about an expected "no" is dropped.
        probe(gitArgs, options) {
            return run(gitArgs, { captureStdout: true, ...options });
        },

        // A question for the remote, which must never stop to ask.
        async probeRemote(gitArgs) {
            return run(gitArgs, { captureStdout: true, env: await getNoPromptEnv() });
        },

        // Resolves 0 (yes), 1 (no), or 128 (git lacks a commit or the ref).
        async isAncestor(ancestor, descendant) {
            const result = await git.probe([ 'merge-base', '--is-ancestor', ancestor, descendant ]);

            expectExitCode(result, [ 0, NOT_ANCESTOR, CANNOT_TELL ]);

            return result.exitCode;
        },

        async isShallow() {
            const result = await git.probe([ 'rev-parse', '--is-shallow-repository' ]);

            expectExitCode(result, [ 0 ]);

            return readBoolean(result);
        },

        // Resolves whether the fetch succeeded. What it prints goes to
        // stderr, with the credentials of the origin URL taken out.
        async fetch(fetchArgs) {
            const sink = createRedactingSink(stderr, originUrl);

            const result = await run([ 'fetch', ...fetchArgs ], {
                captureStdout: true,
                env: await getNoPromptEnv(),
                stderr: sink,
            });

            sink.flush();

            return result.exitCode === 0;
        },

        async fetchOrThrow(fetchArgs, branch) {
            if (!await git.fetch(fetchArgs)) {
                throw createFetchFailedError(branch);
            }
        },
    };

    return git;
}

function createFetchFailedError(branch) {
    return new GitFetchFailedError(
        `git could not fetch the branch "${ branch }" from the git remote "origin", so the check has no answer. `
        + 'That is not the same as an unpushed commit. git\'s own message, on stderr, says why: check the '
        + 'network and your access to the remote, then run the command again.',
    );
}

// A sentence for a developer whose checked-out branch is not the
// environment's, or nothing.
async function describeOtherBranch(git, branch) {
    const current = await git.probe([ 'branch', '--show-current' ]);
    const name = current.exitCode === 0 ? current.stdoutText.trim() : '';

    if (name === '' || name === branch) {
        return '';
    }

    return ` You are on the branch "${ name }": the commit must be on "${ branch }".`;
}

// Passes text on to the stream in whole lines, so a URL split between two
// chunks is still found, with the origin URL's credentials replaced.
function createRedactingSink(stream, originUrl) {
    const redact = createRedactor(originUrl);
    let pending = '';

    return {
        write(text) {
            pending += text;

            const end = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r')) + 1;

            if (end > 0) {
                stream?.write(redact(pending.slice(0, end)));
                pending = pending.slice(end);
            }

            return true;
        },

        flush() {
            if (pending !== '') {
                stream?.write(redact(pending));
                pending = '';
            }
        },
    };
}

function createRedactor(originUrl) {
    const redactedUrl = isNonEmptyString(originUrl) ? redactUrl(originUrl) : originUrl;

    if (redactedUrl === originUrl) {
        return (text) => text;
    }

    // git may print the URL in another form (with a slash added, say), so
    // the credentials are replaced wherever they still stand.
    const userinfo = URL_USERINFO_PATTERN.exec(originUrl)?.[0];
    const redactedUserinfo = URL_USERINFO_PATTERN.exec(redactedUrl)?.[0];

    return (text) => {
        const redacted = text.replaceAll(originUrl, redactedUrl);

        return userinfo && redactedUserinfo ? redacted.replaceAll(userinfo, redactedUserinfo) : redacted;
    };
}

function expectExitCode(result, expected) {
    if (!expected.includes(result.exitCode)) {
        throw new Error(`git ${ result.args.join(' ') } exited with code ${ result.exitCode }.`);
    }
}

function readBoolean(result) {
    const text = result.stdoutText.trim();

    if (text !== 'true' && text !== 'false') {
        throw new Error(`git ${ result.args.join(' ') } printed ${ JSON.stringify(text) }, not true or false.`);
    }

    return text === 'true';
}

function stripLineEnd(text) {
    return text.replace(/\r?\n$/, '');
}

function assertObjectId(value, name) {
    assert(
        isString(value) && OBJECT_ID_PATTERN.test(value),
        `${ name } must be a git object id of 40 or 64 lowercase hex characters`,
    );
}

// The last line of defense against a value git would read as an option or
// as two arguments. It is not the branch rule: the caller applies that.
function assertBranch(value, name) {
    assert(
        isNonEmptyString(value) && !value.startsWith('-') && !hasWhitespaceOrControlCharacter(value),
        `${ name } must be a branch name with no leading "-", no whitespace, and no control character`,
    );
}

function hasWhitespaceOrControlCharacter(text) {
    for (const character of text) {
        const code = character.codePointAt(0);

        if (code < 0x20 || code === 0x7f || /\s/.test(character)) {
            return true;
        }
    }

    return false;
}
