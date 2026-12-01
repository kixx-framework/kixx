/**
 * Sets the Kixx version in every manifest that holds it: core's
 * kixx/plugin.json (the source of truth), devkit/package.json,
 * devkit/deno.json, create-kixx/package.json (its version and its kixx-dev
 * pin), and each plugins/<name>/plugin.json. Only the version strings change.
 * It never touches OLDEST_SUPPORTED_PROJECT_VERSION.
 *
 * Usage: node tools/set-version.js <version>
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { setVersion } from './lib/set-version.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));


async function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1) {
        process.stderr.write('Usage: node tools/set-version.js <version>\n');
        return 1;
    }

    let result;

    try {
        result = await setVersion({ repositoryDirectory: REPOSITORY_DIRECTORY, version: args[0] });
    } catch (error) {
        const written = error.written ?? [];

        if (written.length === 0) {
            process.stderr.write(`set-version: ${ error.message }; no file was changed\n`);
        } else {
            process.stderr.write(
                `set-version: ${ error.message }; already rewritten: ${ written.join(', ') }. `
                + 'Fix the cause and run set-version again.\n',
            );
        }
        return 1;
    }

    if (result.changes.length === 0) {
        process.stdout.write(`Every manifest already holds ${ result.newVersion }; nothing changed\n`);
        return 0;
    }

    for (const change of result.changes) {
        process.stdout.write(`${ change.path } ${ change.field }: ${ change.from } -> ${ result.newVersion }\n`);
    }

    if (result.coreVersionChanged) {
        process.stdout.write(
            `Note: ${ result.oldVersion } -> ${ result.newVersion } changes MAJOR.MINOR.PATCH. Decide by hand whether `
            + 'OLDEST_SUPPORTED_PROJECT_VERSION (devkit/lib/project/project-version.js) and '
            + 'devkit/test/conformance/project-tooling.test.js need to change.\n',
        );
    }

    return 0;
}

process.exitCode = await main();
