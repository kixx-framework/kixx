/**
 * Checks a release tag before the release workflow publishes: the tag is v
 * plus a version, every manifest that holds the Kixx version holds that one,
 * and the version names a dist-tag. On success it prints version= and
 * dist_tag= lines for $GITHUB_OUTPUT.
 *
 * Usage: node tools/check-release.js <tag>
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { checkReleaseTag } from './lib/release-version.js';
import { listVersionManifests, readVersionFields } from './lib/version-manifests.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));


async function main() {
    const args = process.argv.slice(2);

    if (args.length !== 1) {
        process.stderr.write('Usage: node tools/check-release.js <tag>\n');
        return 1;
    }

    const manifests = await readVersionFields(REPOSITORY_DIRECTORY, await listVersionManifests(REPOSITORY_DIRECTORY));
    const { version, distTag, problems } = checkReleaseTag({ tag: args[0], manifests });

    if (problems.length > 0) {
        process.stderr.write(`Can't release ${ args[0] }:\n`);
        for (const problem of problems) {
            process.stderr.write(`  - ${ problem }\n`);
        }
        return 1;
    }

    process.stdout.write(`version=${ version }\ndist_tag=${ distTag }\n`);

    return 0;
}

process.exitCode = await main();
