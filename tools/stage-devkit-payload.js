/**
 * Stages the payload kixx-dev carries into the devkit package before a pack
 * or publish: core, plugins, themes, and the skeleton into devkit/payload/
 * (git-ignored), and devkit/payload/index.json. It replaces any earlier
 * stage.
 *
 * Usage: node tools/stage-devkit-payload.js
 */
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { locatePayload } from '../devkit/lib/payload/locate-payload.js';
import { stageDevkitPayload } from './lib/stage-devkit-payload.js';


const DEVKIT_DIRECTORY = fileURLToPath(new URL('../devkit/', import.meta.url));


async function main() {
    if (process.argv.length > 2) {
        process.stderr.write('Usage: node tools/stage-devkit-payload.js\n');
        return 1;
    }

    // From this repository, the devkit reads its source payload.
    const payload = await locatePayload();
    const { stagedFiles, indexedFiles } = await stageDevkitPayload({ payload, devkitDirectory: DEVKIT_DIRECTORY });

    const where = path.join(DEVKIT_DIRECTORY, 'payload');
    process.stdout.write(
        `staged Kixx ${ payload.version } in ${ where } (${ stagedFiles.length } files; the index lists ${ indexedFiles })\n`,
    );

    return 0;
}

process.exitCode = await main();
