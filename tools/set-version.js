/**
 * Sets the one Kixx version (D32): kixx/plugin.json and every copy listed in
 * tools/lib/version-files.js. Each file keeps its formatting. It runs no git
 * or npm command.
 *
 * Usage: node tools/set-version.js <version>
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { setVersion } from './lib/version-files.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));


function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1) {
        process.stderr.write('Usage: node tools/set-version.js <version>\n');
        return 2;
    }

    const [ version ] = args;
    let changed;

    try {
        changed = setVersion(REPOSITORY_DIRECTORY, version);
    } catch (error) {
        process.stderr.write(`set-version: ${ error.message }\n`);
        return 1;
    }

    if (changed.length === 0) {
        process.stdout.write(`already ${ version }\n`);
    } else {
        for (const filePath of changed) {
            process.stdout.write(`set ${ filePath } to ${ version }\n`);
        }
    }

    return 0;
}

process.exitCode = main();
