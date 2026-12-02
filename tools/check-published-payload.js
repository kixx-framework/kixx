/**
 * Checks that JSR serves the payload of a published @kixx/dev version
 * unchanged: every file of its payload/index.json against the checksum in
 * JSR's version manifest. Run it from a checkout of that version. It reads
 * from jsr.io and writes nothing.
 *
 * Usage: node tools/check-published-payload.js <version>
 */
import fs from 'node:fs/promises';
import process from 'node:process';

import { checkPublishedPayload } from './lib/published-payload.js';


const DENO_MANIFEST = new URL('../devkit/deno.json', import.meta.url);
const USAGE = 'Usage: node tools/check-published-payload.js <version>\n';


async function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1 || args[0].startsWith('-')) {
        process.stderr.write(USAGE);
        return 1;
    }

    try {
        const version = args[0].replace(/^v/, '');
        const { name } = JSON.parse(await fs.readFile(DENO_MANIFEST, 'utf8'));
        const { checkedFiles, problems } = await checkPublishedPayload({ packageName: name, version });

        if (problems.length > 0) {
            process.stderr.write(`JSR doesn't serve the payload of ${ name }@${ version } correctly:\n`);
            for (const problem of problems) {
                process.stderr.write(`  - ${ problem }\n`);
            }
            return 1;
        }

        process.stdout.write(`JSR serves all ${ checkedFiles } payload files of ${ name }@${ version } unchanged\n`);

        return 0;
    } catch (error) {
        process.stderr.write(`check-published-payload: ${ error.message }\n`);
        return 1;
    }
}

process.exitCode = await main();
