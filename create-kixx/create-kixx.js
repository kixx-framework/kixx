#!/usr/bin/env node

// `npm create kixx` runs this bin. It runs `kixx-dev new` in process, with the
// same arguments, help, --json, and exit codes. npm keeps flags for itself
// unless they follow `--`: `npm create kixx@alpha my-site -- --yes`.
//
// `new` ends with "Next: kixx-dev dev", a command an `npm create` user
// doesn't have yet. So, after a successful text-mode run, this prints how to
// install the kixx-dev that just wrote the project (install-hint.js).

import fsp from 'node:fs/promises';
import process from 'node:process';
import { main } from 'kixx-dev/cli';
import { installHint } from './install-hint.js';


// Read rather than imported with `with { type: 'json' }`: the root linter
// parses ES2022, which has no import attributes.
const manifest = JSON.parse(await fsp.readFile(new URL('./package.json', import.meta.url), 'utf8'));

const argv = process.argv.slice(2);
const exitCode = await main([ 'new', ...argv ]);
const hint = installHint({ argv, exitCode, version: manifest.version });

if (hint !== null) {
    process.stdout.write(hint);
}

// Setting the code, rather than exiting, lets pending output flush.
process.exitCode = exitCode;
