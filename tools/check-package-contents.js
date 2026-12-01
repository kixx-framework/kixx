/**
 * Checks the kixx-dev package a release would publish: required files, the
 * version, and size limits (tools/lib/package-contents.js). CI and the
 * release workflow run it after staging and packing.
 *
 * Usage: node tools/check-package-contents.js --npm <pack.json> [--jsr <dry-run output>]
 */
import fs from 'node:fs';
import process from 'node:process';

import { checkPackageContents } from './lib/package-contents.js';


const USAGE = 'Usage: node tools/check-package-contents.js --npm <pack.json> [--jsr <dry-run output>]\n';
const SOURCE_MANIFEST = new URL('../kixx/plugin.json', import.meta.url);


function parseArgs(args) {
    const options = {};

    for (let i = 0; i < args.length; i += 2) {
        const name = args[i];
        const value = args[i + 1];

        if ((name !== '--npm' && name !== '--jsr') || !value || name in options) {
            return null;
        }
        options[name] = value;
    }

    return options['--npm'] ? options : null;
}

function main() {
    const options = parseArgs(process.argv.slice(2));

    if (!options) {
        process.stderr.write(USAGE);
        return 2;
    }

    const version = JSON.parse(fs.readFileSync(SOURCE_MANIFEST, 'utf8')).version;
    const pack = JSON.parse(fs.readFileSync(options['--npm'], 'utf8'));
    const jsrText = options['--jsr'] ? fs.readFileSync(options['--jsr'], 'utf8') : undefined;

    const { problems, report } = checkPackageContents({ pack, jsrText, version });

    for (const line of report) {
        process.stdout.write(`${ line }\n`);
    }
    for (const problem of problems) {
        process.stderr.write(`::error::${ problem }\n`);
    }

    return problems.length === 0 ? 0 : 1;
}

process.exitCode = main();
