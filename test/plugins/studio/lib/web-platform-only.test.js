import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';


const LIB_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'plugins', 'studio', 'lib');

// The engine. It must run unchanged on Node.js, Deno, and Cloudflare Workers
// without nodejs_compat, and must not reach the plugin's other modules (which
// import core), so its relative imports must resolve to files inside these
// three directories.
const ENGINE_DIRECTORIES = [ 'git', 'vfs', 'workspace' ];

const FORBIDDEN_PATTERNS = [
    { label: 'node: import', pattern: /from\s+['"]node:/ },
    { label: 'dynamic node: import', pattern: /import\(\s*['"]node:/ },
    { label: 'cloudflare: import', pattern: /from\s+['"]cloudflare:/ },
    { label: 'dynamic cloudflare: import', pattern: /import\(\s*['"]cloudflare:/ },
    { label: 'require()', pattern: /\brequire\(/ },
    { label: 'Buffer', pattern: /\bBuffer\b/ },
    { label: 'process.', pattern: /\bprocess\./ },
];

const IMPORT_SPECIFIER_PATTERN = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;


async function listJavaScriptFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true, recursive: true });

    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort();
}

function isInsideEngine(target) {
    return ENGINE_DIRECTORIES.some((name) => {
        const relative = path.relative(path.join(LIB_DIRECTORY, name), target);
        return !relative.startsWith('..') && !path.isAbsolute(relative);
    });
}

// When `file` is given, a relative specifier must resolve to an existing file
// inside one of the engine directories.
function findViolations(source, file) {
    const violations = [];

    for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(source)) {
            violations.push(label);
        }
    }

    for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
        const specifier = match[1];
        const isRelative = specifier.startsWith('./') || specifier.startsWith('../');

        if (!isRelative) {
            violations.push(`non-relative import "${ specifier }"`);
        } else if (file) {
            const target = path.resolve(path.dirname(file), specifier);
            if (!isInsideEngine(target)) {
                violations.push(`import "${ specifier }" leaves the engine directories`);
            } else if (!fs.existsSync(target)) {
                violations.push(`import "${ specifier }" does not exist`);
            }
        }
    }

    return violations;
}


describe('studio engine web-platform-only and self-containment guard', ({ it }) => {

    it('finds JavaScript files in each engine directory', async () => {
        for (const name of ENGINE_DIRECTORIES) {
            const files = await listJavaScriptFiles(path.join(LIB_DIRECTORY, name));
            assert(files.length > 0, `expected ${ name }/ to contain .js files`);
        }
    });

    it('has no platform APIs or package imports, and imports only within the engine', async () => {
        const problems = [];

        for (const name of ENGINE_DIRECTORIES) {
            for (const file of await listJavaScriptFiles(path.join(LIB_DIRECTORY, name))) {
                const source = await fsp.readFile(file, 'utf8');
                for (const violation of findViolations(source, file)) {
                    problems.push(`${ path.relative(LIB_DIRECTORY, file) }: ${ violation }`);
                }
            }
        }

        assertEqual('', problems.join('\n'));
    });

    it('flags each forbidden pattern and non-relative import', () => {
        const samples = [
            'import fs from \'node:fs\';',
            'const fs = await import(\'node:fs\');',
            'import { DurableObject } from \'cloudflare:workers\';',
            'const m = await import(\'cloudflare:workers\');',
            'const fs = require(\'fs\');',
            'const b = Buffer.from([]);',
            'const env = process.env;',
            'import { isString } from \'kixx-assert\';',
        ];

        for (const sample of samples) {
            assert(findViolations(sample).length > 0, `expected a violation for: ${ sample }`);
        }

        assertEqual(0, findViolations('import { toHex } from \'../bytes/bytes.js\';').length);
    });

    it('flags a relative import that leaves the engine directories or does not exist', () => {
        const file = path.join(LIB_DIRECTORY, 'git', 'index.js');
        const escapingSamples = [
            'import { toKixxError } from \'../engine-errors.js\';',
            'const m = await import(\'../engine-errors.js\');',
            '/** @param {import(\'../../adapters/node/lib/workspace-storage.js\').default} storage */',
            'import { isString } from \'../../../../kixx/assertions/mod.js\';',
            'import { missing } from \'./no-such-file.js\';',
        ];

        for (const sample of escapingSamples) {
            assertEqual(1, findViolations(sample, file).length, `expected a containment violation for: ${ sample }`);
        }

        assertEqual(0, findViolations('import { createWorkspace } from \'../workspace/index.js\';', file).length);
        assertEqual(0, findViolations('import { VfsError } from \'../vfs/errors.js\';', file).length);
    });
});
