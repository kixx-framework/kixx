/**
 * Checks what the JSR package @kixx/dev would ship, from the saved stderr of
 * `deno publish --dry-run`: the required files, every staged payload file and
 * no other copy of one, no tests, and JSR's size and path limits. Stage the payload first. It never
 * runs deno itself.
 *
 * Usage: node tools/check-package-contents.js <deno-publish.txt>
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parsePayloadIndex, PAYLOAD_INDEX_PATH } from '../devkit/lib/payload/payload-index.js';
import { checkPackageContents, parseDenoPublishDryRun } from './lib/package-contents.js';


const DEVKIT_DIRECTORY = fileURLToPath(new URL('../devkit/', import.meta.url));
const USAGE = 'Usage: node tools/check-package-contents.js <deno-publish.txt>\n';


async function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1) {
        process.stderr.write(USAGE);
        return 1;
    }

    try {
        const text = await fs.readFile(path.resolve(args[0]), 'utf8');
        const { name, version, files: absolutePaths } = parseDenoPublishDryRun(text);

        // Deno prints real paths, so compare against the devkit's real path.
        const devkitDirectory = await fs.realpath(DEVKIT_DIRECTORY);
        const files = [];

        for (const absolutePath of absolutePaths) {
            const relativePath = path.relative(devkitDirectory, absolutePath);

            if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
                throw new Error(`${ absolutePath } is outside ${ devkitDirectory }; was the dry run for devkit/deno.json?`);
            }

            const { size } = await fs.stat(absolutePath);
            files.push({ path: relativePath.split(path.sep).join('/'), size });
        }

        const indexPath = path.join(devkitDirectory, ...PAYLOAD_INDEX_PATH.split('/'));
        const payloadIndex = parsePayloadIndex(await fs.readFile(indexPath, 'utf8'), indexPath);
        const problems = checkPackageContents({ files, payloadIndex });

        if (problems.length > 0) {
            process.stderr.write(`${ name }@${ version } would not ship correctly:\n`);
            for (const problem of problems) {
                process.stderr.write(`  - ${ problem }\n`);
            }
            return 1;
        }

        const total = files.reduce((sum, file) => sum + file.size, 0);
        process.stdout.write(`${ name }@${ version } ships ${ files.length } files, ${ total } bytes\n`);

        return 0;
    } catch (error) {
        process.stderr.write(`check-package-contents: ${ error.message }\n`);
        return 1;
    }
}

process.exitCode = await main();
