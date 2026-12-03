import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { readCommitCode } from '../../../lib/publishing/commit-fingerprint.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const COMMIT = 'a'.repeat(40);

const ENTRIES = Object.freeze([
    Object.freeze({ path: 'app/app.js', mode: '100644', oid: '1'.repeat(40) }),
    Object.freeze({ path: 'pages/page.json', mode: '100644', oid: '2'.repeat(40) }),
]);


describe('publishing/commit-fingerprint', ({ it }) => {
    it('lists the commit in the project and hands git\'s bytes to the project\'s parser as they are', async () => {
        const listing = new Uint8Array([ 0x31, 0x30, 0xff, 0x00 ]);
        const { tooling, calls } = makeTooling();
        const git = makeGit(listing);

        await readCommitCode({ projectDirectory: PROJECT_DIRECTORY, tooling, git, commit: COMMIT });

        assertEqual(JSON.stringify([ { directory: PROJECT_DIRECTORY, commit: COMMIT } ]), JSON.stringify(git.calls));
        assert(calls.parseGitLsTree[0] === listing, 'the same bytes, undecoded');
    });

    it('fingerprints the parser\'s entries with the installation\'s content roots', async () => {
        const { tooling, calls, installation, contentRoots } = makeTooling();

        await readCommitCode({
            projectDirectory: PROJECT_DIRECTORY,
            tooling,
            git: makeGit(new Uint8Array()),
            commit: COMMIT,
        });

        // Read as the dev server's restart rule reads them.
        assertEqual(PROJECT_DIRECTORY, calls.readInstallation[0].fileSystem.fileSystemRoot);
        assert(calls.listPluginContentRoots[0] === installation, 'lists the roots of that installation');

        assertEqual(1, calls.computeCodeFingerprint.length);
        assertEqual('entries,contentRoots', Object.keys(calls.computeCodeFingerprint[0]).join(','));
        assert(calls.computeCodeFingerprint[0].entries === ENTRIES, 'the parser\'s entries');
        assert(calls.computeCodeFingerprint[0].contentRoots === contentRoots, 'the installation\'s content roots');
    });

    it('resolves the entries and the fingerprint exactly as the project returned them', async () => {
        // A format this devkit has never seen.
        const { tooling } = makeTooling({ fingerprint: 'kxfp9:not-ours-to-judge' });

        const code = await readCommitCode({
            projectDirectory: PROJECT_DIRECTORY,
            tooling,
            git: makeGit(new Uint8Array()),
            commit: COMMIT,
        });

        assertEqual('entries,fingerprint', Object.keys(code).join(','));
        assert(code.entries === ENTRIES, 'the entries');
        assertEqual('kxfp9:not-ours-to-judge', code.fingerprint);
    });

    it('lets the parser\'s ValidationError through', async () => {
        const failure = new Error('git ls-tree record 3: the path is not valid UTF-8');
        failure.name = 'ValidationError';

        const { tooling, calls } = makeTooling();

        tooling.tooling.parseGitLsTree = () => {
            throw failure;
        };

        const caught = await catchAsyncError(() => readCommitCode({
            projectDirectory: PROJECT_DIRECTORY,
            tooling,
            git: makeGit(new Uint8Array()),
            commit: COMMIT,
        }));

        assert(caught === failure, 'the same error');
        assertEqual(0, calls.computeCodeFingerprint.length);
    });

    it('requires a project directory and git.listTree()', async () => {
        const { tooling } = makeTooling();
        const args = { projectDirectory: PROJECT_DIRECTORY, tooling, git: makeGit(new Uint8Array()), commit: COMMIT };

        for (const overrides of [ { projectDirectory: '' }, { git: {} } ]) {
            const caught = await catchAsyncError(() => readCommitCode({ ...args, ...overrides }));

            assertEqual('AssertionError', caught?.name);
        }
    });
});

function makeGit(listing) {
    const calls = [];

    return {
        calls,
        async listTree(args) {
            calls.push(args);
            return listing;
        },
    };
}

// What the loader resolves, with stand-ins for the project's functions that
// record what they were given.
function makeTooling(options) {
    const { fingerprint = `kxfp1:${ 'f'.repeat(64) }` } = options ?? {};

    const installation = { plugins: [] };
    const contentRoots = [ { plugin: 'visits', pagesDirectory: 'plugins/visits/pages' } ];

    const calls = {
        parseGitLsTree: [],
        readInstallation: [],
        listPluginContentRoots: [],
        computeCodeFingerprint: [],
    };

    const tooling = {
        tooling: {
            parseGitLsTree(output) {
                calls.parseGitLsTree.push(output);
                return ENTRIES;
            },
            async readInstallation(args) {
                calls.readInstallation.push(args);
                return installation;
            },
            listPluginContentRoots(value) {
                calls.listPluginContentRoots.push(value);
                return contentRoots;
            },
            async computeCodeFingerprint(args) {
                calls.computeCodeFingerprint.push(args);
                return fingerprint;
            },
        },
        createProjectFileSystem(projectDirectory) {
            return { fileSystemRoot: projectDirectory };
        },
    };

    return { tooling, calls, installation, contentRoots };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
