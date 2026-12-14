/**
 * Deploys the built test app to the integration suite's Cloudflare target
 * with the real `kixx-dev deploy -e production`.
 *
 * It commits the build (test-app/build/) to a git repository kept between
 * runs in test-app/deployed/ (git-ignored), pushes to that repository's
 * local bare `origin`, and runs `kixx-dev deploy` there, on the runtime this
 * script runs on. Its exit code is `kixx-dev`'s. It does not build: run
 * `node tools/build-test-app.js` first.
 *
 * It needs INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN and
 * INTEGRATION_TESTS_DEPLOY_KEY in the environment, and passes them to
 * `kixx-dev` as CLOUDFLARE_API_TOKEN and KIXX_DEPLOY_KEY, in its environment
 * only. INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID is optional.
 *
 * Usage: node test-app/deploy-cloudflare.js [--dry-run] [--force --reason <text>] [--build-id <id>] [--allow-downtime] [--json]
 *        deno run -A test-app/deploy-cloudflare.js [...]
 *
 * The arguments go to `kixx-dev deploy`. The operator runs this; agents and
 * tests never do. The logic is in lib/deploy-test-app.js.
 */
import process from 'node:process';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { deployTestApp } from './lib/deploy-test-app.js';
import { getRuntimeCommand } from './lib/server-process.js';
import { NAMED_TARGET_BASE_URLS } from './lib/targets.js';


async function main() {
    process.exitCode = await deployTestApp({
        argv: process.argv.slice(2),
        env: { ...process.env },
        runtime: getRuntimeCommand(process),
        spawn,
        fileSystem: {
            exists: (file) => fsp.access(file).then(() => true, () => false),
            readDirectory: (directory) => fsp.readdir(directory),
            makeDirectory: (directory) => fsp.mkdir(directory, { recursive: true }),
            remove: (file) => fsp.rm(file, { recursive: true, force: true }),
            copyDirectory: (source, destination) => fsp.cp(source, destination, { recursive: true }),
            readFile: (file) => fsp.readFile(file, 'utf8'),
            writeFile: (file, text) => fsp.writeFile(file, text),
        },
        print: (line) => process.stdout.write(`${ line }\n`),
        buildDirectory: fileURLToPath(new URL('./build', import.meta.url)),
        deployedDirectory: fileURLToPath(new URL('./deployed', import.meta.url)),
        sourceDirectory: fileURLToPath(new URL('..', import.meta.url)),
        kixxDevFile: fileURLToPath(new URL('../devkit/kixx-dev.js', import.meta.url)),
        siteUrl: NAMED_TARGET_BASE_URLS.get('cloudflare'),
    });
}

main();
