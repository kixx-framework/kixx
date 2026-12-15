import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import * as workspace from '../../../../../plugins/studio/lib/workspace/index.js';


const LIB_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'plugins', 'studio', 'lib');

// lib/workspace may import its own modules and only these from lib/git and
// lib/vfs.
const ALLOWED_EXTERNAL_IMPORTS = new Set([
    'git/index.js',
    'git/commands/prune.js',
    'git/protocol/backoff.js',
    'vfs/index.js',
    'vfs/tree.js',
    'vfs/paths.js',
    'vfs/schema.js',
    'vfs/glob.js',
    'vfs/search.js',
]);

// Static imports only: JSDoc `import('...')` type references are not
// runtime imports.
const IMPORT_SPECIFIER_PATTERN = /\bfrom\s*['"]([^'"]+)['"]/g;

async function listImports(directory) {
    const imports = [];

    for (const name of await fsp.readdir(directory)) {
        if (!name.endsWith('.js')) {
            continue;
        }
        const source = await fsp.readFile(path.join(directory, name), 'utf8');
        for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
            imports.push({ file: name, target: path.relative(LIB_DIRECTORY, path.resolve(directory, match[1])) });
        }
    }

    return imports;
}


describe('workspace (public entry point)', ({ it }) => {

    it('exports exactly createWorkspace', () => {
        assertEqual('createWorkspace', Object.keys(workspace).sort().join(','));
    });

    it('imports only the allowed lib/git and lib/vfs modules', async () => {
        const problems = [];

        for (const { file, target } of await listImports(path.join(LIB_DIRECTORY, 'workspace'))) {
            if (!target.startsWith('workspace/') && !ALLOWED_EXTERNAL_IMPORTS.has(target)) {
                problems.push(`workspace/${ file } imports ${ target }`);
            }
        }

        assertEqual('', problems.join('\n'));
    });

    it('keeps lib/git and lib/vfs free of lib/workspace imports', async () => {
        const problems = [];

        for (const directory of [ 'git', 'vfs' ]) {
            const entries = await fsp.readdir(path.join(LIB_DIRECTORY, directory), { recursive: true });
            for (const entry of entries.filter((name) => name.endsWith('.js'))) {
                const source = await fsp.readFile(path.join(LIB_DIRECTORY, directory, entry), 'utf8');
                if (/['"][./]*workspace\//.test(source)) {
                    problems.push(`${ directory }/${ entry }`);
                }
            }
        }

        assertEqual('', problems.join('\n'));
    });
});
