import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';


const ROOT_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// lib/ is vendored as one folder, so its relative imports must resolve to
// files inside it. worker/ may also import the Workers runtime module (only
// worker/workspace-object.js does).
const SCANNED_DIRECTORIES = [
    { name: 'lib', allowedImports: [], isSelfContained: true },
    { name: 'worker', allowedImports: [ 'cloudflare:workers' ] },
];

// lib/ and worker/ must run unchanged on workerd without nodejs_compat, and
// the package has no runtime dependencies, so these patterns must never
// appear there.
const FORBIDDEN_PATTERNS = [
    { label: 'node: import', pattern: /from\s+['"]node:/ },
    { label: 'dynamic node: import', pattern: /import\(\s*['"]node:/ },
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

// When `containment` is given, a relative specifier from `containment.file`
// must resolve to an existing file inside `containment.directory`.
function findViolations(source, allowedImports, containment) {
    const violations = [];

    for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(source)) {
            violations.push(label);
        }
    }

    for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
        const specifier = match[1];
        const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
        if (!isRelative && !(allowedImports ?? []).includes(specifier)) {
            violations.push(`non-relative import "${ specifier }"`);
        }

        if (isRelative && containment) {
            const target = path.resolve(path.dirname(containment.file), specifier);
            const relative = path.relative(containment.directory, target);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                violations.push(`import "${ specifier }" escapes ${ path.basename(containment.directory) }/`);
            } else if (!fs.existsSync(target)) {
                violations.push(`import "${ specifier }" does not exist`);
            }
        }
    }

    return violations;
}


describe('lib/ and worker/ web-platform-only and lib/ self-containment guard', ({ it }) => {

    it('finds JavaScript files under lib/ and worker/', async () => {
        for (const { name } of SCANNED_DIRECTORIES) {
            const files = await listJavaScriptFiles(path.join(ROOT_DIRECTORY, name));
            assert(files.length > 0, `expected ${ name }/ to contain .js files`);
        }
    });

    it('has no Node APIs or package imports in lib/ or worker/, and lib/ imports only within itself', async () => {
        const problems = [];

        for (const { name, allowedImports, isSelfContained } of SCANNED_DIRECTORIES) {
            const directory = path.join(ROOT_DIRECTORY, name);
            for (const file of await listJavaScriptFiles(directory)) {
                const source = await fsp.readFile(file, 'utf8');
                const containment = isSelfContained ? { file, directory } : null;
                for (const violation of findViolations(source, allowedImports, containment)) {
                    problems.push(`${ path.relative(ROOT_DIRECTORY, file) }: ${ violation }`);
                }
            }
        }

        assertEqual('', problems.join('\n'));
    });

    it('flags each forbidden pattern', () => {
        const samples = [
            'import fs from \'node:fs\';',
            'const fs = await import(\'node:fs\');',
            'const fs = require(\'fs\');',
            'const b = Buffer.from([]);',
            'const env = process.env;',
            'import { isString } from \'kixx-assert\';',
        ];

        for (const sample of samples) {
            assert(findViolations(sample).length > 0, `expected a violation for: ${ sample }`);
        }

        assertEqual(0, findViolations('import { toHex } from \'../bytes/bytes.js\';').length);
        assertEqual(1, findViolations('import { DurableObject } from \'cloudflare:workers\';').length);
        assertEqual(0, findViolations('import { DurableObject } from \'cloudflare:workers\';', [ 'cloudflare:workers' ]).length);
        assert(findViolations('import fs from \'node:fs\';', [ 'cloudflare:workers' ]).length > 0, 'node: stays forbidden in worker/');

        const libDirectory = path.join(ROOT_DIRECTORY, 'lib');
        const containment = { file: path.join(libDirectory, 'git', 'index.js'), directory: libDirectory };
        const escapingSamples = [
            'import { main } from \'../../worker/index.js\';',
            'const m = await import(\'../../worker/index.js\');',
            '/** @param {import(\'../../worker/index.js\').Env} env */',
            'import { missing } from \'./no-such-file.js\';',
        ];

        for (const sample of escapingSamples) {
            assertEqual(1, findViolations(sample, [], containment).length, `expected a containment violation for: ${ sample }`);
        }

        assertEqual(0, findViolations('import { createWorkspace } from \'../workspace/index.js\';', [], containment).length);
    });

    it('declares no runtime dependencies in package.json', async () => {
        const packageJson = JSON.parse(await fsp.readFile(path.join(ROOT_DIRECTORY, 'package.json'), 'utf8'));
        const dependencies = packageJson.dependencies ?? {};

        assertEqual(0, Object.keys(dependencies).length);
    });
});
