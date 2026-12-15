/**
 * Real-git test helpers: scratch directories, isolated git invocations,
 * fixture repositories, "other writer" commits, and object inspection.
 *
 * Shared on purpose (an exception to the unit-testing guide's preference for
 * file-local helpers): these wrap a real external process for every
 * integration test. Keep them small and generic.
 * @module test/plugins/studio/helpers/git-fixtures
 */

import process from 'node:process';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';


const SCRATCH_ROOT = os.tmpdir();

const DEFAULT_IDENTITY = {
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Fixture Committer',
    GIT_COMMITTER_EMAIL: 'committer@example.com',
};


/**
 * Creates a unique, empty directory under the system temporary directory.
 * The caller removes it (for example in an `after` hook).
 * @param {string} prefix - Leading part of the directory name
 * @returns {Promise<string>} Absolute path
 */
export async function makeScratchDirectory(prefix) {
    await fsp.mkdir(SCRATCH_ROOT, { recursive: true });
    return await fsp.mkdtemp(path.join(SCRATCH_ROOT, prefix));
}

/**
 * Runs git isolated from the user's and system configuration, with a fixed
 * author and committer identity.
 * @param {string[]} args - Arguments after `git`
 * @param {Object} [options]
 * @param {string} [options.cwd] - Working directory
 * @param {string|Uint8Array} [options.input] - Bytes written to stdin
 * @param {Object<string, string>} [options.env] - Extra environment variables, applied last
 * @returns {Promise<{ stdout: Uint8Array, stderr: string }>}
 * @throws {Error} When git exits non-zero; the message includes stderr
 */
export function runGit(args, options) {
    const { cwd, input, env } = options ?? {};

    return new Promise((resolve, reject) => {
        const child = spawn('git', args, {
            cwd,
            env: buildGitEnvironment(env),
            stdio: [ 'pipe', 'pipe', 'pipe' ],
        });

        const stdoutChunks = [];
        const stderrChunks = [];

        child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
        child.on('error', reject);

        child.on('close', (exitCode) => {
            const stdout = new Uint8Array(Buffer.concat(stdoutChunks));
            const stderr = Buffer.concat(stderrChunks).toString('utf8');

            if (exitCode === 0) {
                resolve({ stdout, stderr });
            } else {
                const stdoutText = Buffer.from(stdout).toString('utf8');
                reject(new Error(`git ${ args.join(' ') } exited with ${ exitCode }\n${ stderr }${ stdoutText }`));
            }
        });

        child.stdin.on('error', () => {});
        child.stdin.end(input ?? '');
    });
}

/**
 * A fixture file's content: text or bytes for a regular file,
 * `{ content, isExecutable: true }` for a `100755` file, or
 * `{ symlink: '<target>' }` for a `120000` symlink.
 * @typedef {string|Uint8Array|{ content: string|Uint8Array, isExecutable: boolean }|{ symlink: string }} FixtureFile
 */

/**
 * Creates a bare repository with one commit built from `files`.
 * @param {string} root - Directory to create `<name>.git` in
 * @param {string} name - Repository name without `.git`
 * @param {Object} [options]
 * @param {Object<string, FixtureFile>} [options.files={}] - Path to content
 * @param {Object<string, string>} [options.gitlinks={}] - Path to the commit
 *   oid of a `160000` submodule entry (no `.gitmodules` is written)
 * @param {string} [options.branch='main']
 * @param {string} [options.message='Initial commit']
 * @param {string} [options.date] - Fixed author and committer date (any git date format)
 * @returns {Promise<{ gitDir: string, headOid: string }>}
 */
export async function createBareRepo(root, name, options) {
    const {
        files = {},
        gitlinks = {},
        branch = 'main',
        message = 'Initial commit',
        date,
    } = options ?? {};

    const gitDir = path.join(root, `${ name }.git`);
    await runGit([ 'init', '-q', '--bare', '-b', branch, gitDir ]);

    const workDir = await makeScratchDirectory('work-');
    try {
        await runGit([ 'init', '-q', '-b', branch, workDir ]);
        const executables = await writeFiles(workDir, files);
        await commitAll(workDir, message, date, { executables, gitlinks });
        await runGit([ 'push', '-q', gitDir, `HEAD:refs/heads/${ branch }` ], { cwd: workDir });
    } finally {
        await fsp.rm(workDir, { recursive: true, force: true });
    }

    return { gitDir, headOid: await revParse(gitDir, branch) };
}

/**
 * Creates a bare repository with no commits and no refs, as a host such as
 * GitHub creates a new, empty repository.
 * @param {string} root - Directory to create `<name>.git` in
 * @param {string} name - Repository name without `.git`
 * @param {Object} [options]
 * @param {string} [options.branch='main'] - The branch `HEAD` names
 * @returns {Promise<{ gitDir: string }>}
 */
export async function createEmptyBareRepo(root, name, options) {
    const { branch = 'main' } = options ?? {};

    const gitDir = path.join(root, `${ name }.git`);
    await runGit([ 'init', '-q', '--bare', '-b', branch, gitDir ]);

    return { gitDir };
}

/**
 * Simulates a concurrent writer: clones the bare repository over `file://`,
 * applies edits and deletes, commits, and pushes.
 * @param {string} gitDir - Bare repository path
 * @param {Object} [options]
 * @param {Object<string, FixtureFile>} [options.files={}] - Paths to write
 * @param {Object<string, string>} [options.gitlinks={}] - Path to the commit
 *   oid of a `160000` submodule entry
 * @param {string[]} [options.deletes=[]] - Paths to remove (files or directories)
 * @param {string} [options.message='Other writer commit']
 * @param {string} [options.branch='main']
 * @param {string} [options.date] - Fixed author and committer date
 * @returns {Promise<string>} The new branch tip oid
 */
export async function pushOtherWriterCommit(gitDir, options) {
    const {
        files = {},
        gitlinks = {},
        deletes = [],
        message = 'Other writer commit',
        branch = 'main',
        date,
    } = options ?? {};

    const workDir = await makeScratchDirectory('other-writer-');
    try {
        await runGit([ 'clone', '-q', '--branch', branch, `file://${ gitDir }`, workDir ]);

        if (deletes.length > 0) {
            await runGit([ 'rm', '-q', '-r', '--', ...deletes ], { cwd: workDir });
        }
        const executables = await writeFiles(workDir, files);
        await commitAll(workDir, message, date, { executables, gitlinks });
        await runGit([ 'push', '-q', 'origin', `HEAD:refs/heads/${ branch }` ], { cwd: workDir });
    } finally {
        await fsp.rm(workDir, { recursive: true, force: true });
    }

    return await revParse(gitDir, branch);
}

/**
 * Reads every object in a repository.
 * @param {string} gitDir
 * @returns {Promise<Array<{ oid: string, type: string, data: Uint8Array }>>}
 */
export async function readAllObjects(gitDir) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'cat-file', '--batch-all-objects', '--batch' ]);
    return parseBatchOutput(stdout);
}

/**
 * Reads one object.
 * @param {string} gitDir
 * @param {string} oid - Object id or any revision git accepts
 * @returns {Promise<{ oid: string, type: string, data: Uint8Array }>}
 * @throws {Error} When the object is missing
 */
export async function catFile(gitDir, oid) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'cat-file', '--batch' ], { input: `${ oid }\n` });
    const [ object ] = parseBatchOutput(stdout);

    if (!object) {
        throw new Error(`Object not found: ${ oid }`);
    }

    return object;
}

/**
 * Resolves a revision to a full oid.
 * @param {string} gitDir
 * @param {string} rev
 * @returns {Promise<string>}
 * @throws {Error} When the revision does not resolve
 */
export async function revParse(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-parse', '--verify', '--end-of-options', rev ]);
    return Buffer.from(stdout).toString('utf8').trim();
}

/**
 * Runs `git fsck --strict`.
 * @param {string} gitDir
 * @returns {Promise<string>} fsck's combined output (dangling notes, if any)
 * @throws {Error} With fsck's output when it reports a problem
 */
export async function fsckStrict(gitDir) {
    const { stdout, stderr } = await runGit([ '--git-dir', gitDir, 'fsck', '--strict' ]);
    return Buffer.from(stdout).toString('utf8') + stderr;
}


function buildGitEnvironment(extra) {
    return {
        PATH: process.env.PATH,
        // HOME points into the scratch root so no user attributes, hooks, or
        // credential helpers under ~/.config/git can leak into fixtures.
        HOME: SCRATCH_ROOT,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        ...DEFAULT_IDENTITY,
        ...extra,
    };
}

// Returns the paths to mark executable, which needs the index (the work
// tree's file mode is not trusted: core.fileMode may be off).
async function writeFiles(workDir, files) {
    const executables = [];

    for (const [ filepath, value ] of Object.entries(files)) {
        const absolutePath = path.join(workDir, filepath);
        await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
        await fsp.rm(absolutePath, { recursive: true, force: true });

        if (typeof value?.symlink === 'string') {
            await fsp.symlink(value.symlink, absolutePath);
        } else if (value?.isExecutable === true) {
            await fsp.writeFile(absolutePath, value.content);
            executables.push(filepath);
        } else {
            await fsp.writeFile(absolutePath, value);
        }
    }

    return executables;
}

async function commitAll(workDir, message, date, options) {
    const { executables = [], gitlinks = {} } = options ?? {};
    const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};

    await runGit([ 'add', '-A' ], { cwd: workDir });
    for (const filepath of executables) {
        await runGit([ 'update-index', '--chmod=+x', '--', filepath ], { cwd: workDir });
    }
    for (const [ filepath, oid ] of Object.entries(gitlinks)) {
        await runGit([ 'update-index', '--add', '--cacheinfo', `160000,${ oid },${ filepath }` ], { cwd: workDir });
    }
    await runGit([ 'commit', '-q', '--allow-empty', '-m', message ], { cwd: workDir, env });
}

function parseBatchOutput(stdout) {
    const objects = [];
    let offset = 0;

    while (offset < stdout.length) {
        const newline = stdout.indexOf(0x0a, offset);
        const header = Buffer.from(stdout.subarray(offset, newline)).toString('utf8');
        const [ oid, type, sizeText ] = header.split(' ');

        // `--batch` reports unknown names as "<name> missing".
        if (type === 'missing') {
            offset = newline + 1;
            continue;
        }

        const size = Number.parseInt(sizeText, 10);
        const dataStart = newline + 1;

        objects.push({ oid, type, data: stdout.slice(dataStart, dataStart + size) });

        // Each object's content is followed by a newline separator.
        offset = dataStart + size + 1;
    }

    return objects;
}
