/**
 * Checks a release tag against kixx/plugin.json's version, refuses a stable
 * version until S55, and prints the npm dist-tag
 * (tools/lib/release-version.js). The release workflow appends the output
 * to $GITHUB_OUTPUT.
 *
 * Usage: node tools/check-release-version.js <tag>
 */
import fs from 'node:fs';
import process from 'node:process';

import { checkReleaseVersion, formatReleaseOutput } from './lib/release-version.js';


const SOURCE_MANIFEST = new URL('../kixx/plugin.json', import.meta.url);


function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1) {
        process.stderr.write('Usage: node tools/check-release-version.js <tag>\n');
        return 2;
    }

    const sourceVersion = JSON.parse(fs.readFileSync(SOURCE_MANIFEST, 'utf8')).version;
    const result = checkReleaseVersion({ tag: args[0], sourceVersion });

    if (result.problems.length > 0) {
        for (const problem of result.problems) {
            process.stderr.write(`::error::${ problem }\n`);
        }
        return 1;
    }

    process.stdout.write(formatReleaseOutput(result));
    return 0;
}

process.exitCode = main();
