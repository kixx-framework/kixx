import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    DIVERGED_CONFLICT_FIELDS,
    DIVERGED_DATA_FIELDS,
    REVERT_CONFLICT_DATA_FIELDS,
    REVERT_CONFLICT_FIELDS,
    STALE_ONTO_DATA_FIELDS,
} from './workspace/workspace-scenarios.js';


const LIB_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'plugins', 'studio', 'lib');

// Libraries whose README must name every runtime export of index.js.
const DOCUMENTED_LIBRARIES = [ 'git', 'vfs', 'workspace' ];

// `](target)`; the target ends at whitespace or `)`.
const MARKDOWN_LINK_PATTERN = /\]\(([^)\s]+)\)/g;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;

// Code tokens of the conflict stop contract that workspace/README.md must
// show; the scenarios pin the field lists to real errors.
const CONFLICT_STOP_TOKENS = [
    '\'diverged\'',
    ...DIVERGED_DATA_FIELDS,
    ...DIVERGED_CONFLICT_FIELDS,
];

// Code tokens of the revert conflict contract; the scenarios pin the field
// lists to a real rejection.
const REVERT_CONFLICT_TOKENS = [
    '\'revert-conflict\'',
    ...REVERT_CONFLICT_DATA_FIELDS,
    ...REVERT_CONFLICT_FIELDS,
];

// Code tokens of the sync({ onto }) contract; the scenarios pin the fields to real errors.
const ONTO_TOKENS = [ 'onto', '\'stale-onto\'', ...STALE_ONTO_DATA_FIELDS ];

// Prose only the "Resolving a conflict" section has, so removing the
// section fails even though the tokens above appear elsewhere.
const ONTO_PHRASES = [
    '### Resolving a conflict (`onto`)',
    'commits the caller\'s resolution on the remote tip',
    'Warning, deferred paths:',
    'A caller cannot "keep base" through `onto`.',
];

// Workspace members that are not exports of index.js, so the export check
// above does not cover them.
const WORKSPACE_READ_METHODS = [ 'listVersions', 'createCheckpoint', 'listCheckpoints', 'deleteCheckpoints', 'restore', 'discard', 'revert', 'readCommitInfo', 'listFilesAt', 'readBlob', 'diffCommits' ];


async function listMarkdownFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true, recursive: true });

    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort();
}

async function isFile(pathname) {
    try {
        return (await fsp.stat(pathname)).isFile();
    } catch {
        return false;
    }
}

// An export counts as documented when it appears in code as `name` or as a
// call signature, `name(...)`.
function findMissingExports(readme, exportNames) {
    return exportNames.filter((name) => !readme.includes(`\`${ name }\``) && !readme.includes(`\`${ name }(`));
}


describe('lib/ documentation guard', ({ it }) => {

    it('has lib/README.md', async () => {
        assert(await isFile(path.join(LIB_DIRECTORY, 'README.md')), 'expected lib/README.md');
    });

    it('names every runtime export of each documented library in its README', async () => {
        const problems = [];

        for (const library of DOCUMENTED_LIBRARIES) {
            const module = await import(pathToFileURL(path.join(LIB_DIRECTORY, library, 'index.js')).href);
            const readme = await fsp.readFile(path.join(LIB_DIRECTORY, library, 'README.md'), 'utf8');

            for (const name of findMissingExports(readme, Object.keys(module))) {
                problems.push(`${ library }/README.md does not mention \`${ name }\``);
            }
        }

        assertEqual('', problems.join('\n'));
    });

    it('detects an export missing from a README', () => {
        assertEqual('b,c', findMissingExports('`a` and `ab` and `d(x)` and c', [ 'a', 'b', 'c', 'd' ]).join(','));
    });

    it('documents the conflict stop contract', async () => {
        const readme = await fsp.readFile(path.join(LIB_DIRECTORY, 'workspace', 'README.md'), 'utf8');
        const missing = CONFLICT_STOP_TOKENS.filter((token) => !readme.includes(`\`${ token }\``));

        assertEqual('', missing.map((token) => `workspace/README.md does not mention \`${ token }\``).join('\n'));
    });

    it('documents the revert conflict contract in workspace/README.md', async () => {
        const readme = await fsp.readFile(path.join(LIB_DIRECTORY, 'workspace', 'README.md'), 'utf8');
        const missing = REVERT_CONFLICT_TOKENS.filter((token) => !readme.includes(`\`${ token }\``));

        assertEqual('', missing.map((token) => `workspace/README.md does not mention \`${ token }\``).join('\n'));
    });

    it('documents the sync onto contract in workspace/README.md', async () => {
        const readme = await fsp.readFile(path.join(LIB_DIRECTORY, 'workspace', 'README.md'), 'utf8');
        const missing = ONTO_TOKENS.filter((token) => !readme.includes(`\`${ token }\``));

        assertEqual('', missing.map((token) => `workspace/README.md does not mention \`${ token }\``).join('\n'));
    });

    it('has the resolving-a-conflict section in workspace/README.md', async () => {
        const readme = await fsp.readFile(path.join(LIB_DIRECTORY, 'workspace', 'README.md'), 'utf8');
        const missing = ONTO_PHRASES.filter((phrase) => !readme.includes(phrase));

        assertEqual('', missing.map((phrase) => `workspace/README.md does not contain "${ phrase }"`).join('\n'));
    });

    it('documents the workspace read methods in workspace/README.md', async () => {
        const readme = await fsp.readFile(path.join(LIB_DIRECTORY, 'workspace', 'README.md'), 'utf8');
        const missing = findMissingExports(readme, WORKSPACE_READ_METHODS);

        assertEqual('', missing.map((name) => `workspace/README.md does not mention \`${ name }\``).join('\n'));
    });

    it('resolves every relative Markdown link under lib/ to a file inside lib/', async () => {
        const problems = [];

        for (const file of await listMarkdownFiles(LIB_DIRECTORY)) {
            const source = await fsp.readFile(file, 'utf8');

            for (const match of source.matchAll(MARKDOWN_LINK_PATTERN)) {
                const link = match[1];
                if (SCHEME_PATTERN.test(link) || link.startsWith('#')) {
                    continue;
                }

                const target = path.resolve(path.dirname(file), decodeURI(link.split('#')[0]));
                const relative = path.relative(LIB_DIRECTORY, target);
                const label = `${ path.relative(LIB_DIRECTORY, file) }: ${ link }`;

                if (relative === '..' || relative.startsWith(`..${ path.sep }`) || path.isAbsolute(relative)) {
                    problems.push(`${ label } leaves lib/`);
                } else if (!await isFile(target)) {
                    problems.push(`${ label } does not exist`);
                }
            }
        }

        assertEqual('', problems.join('\n'));
    });
});
