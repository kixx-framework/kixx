#!/usr/bin/env node

// `npm create kixx` runs this file. It runs `kixx-dev new` with the user's
// arguments, in this process: kixx-dev.js reads process.argv, the real
// streams, and stdin, and sets process.exitCode, so exit codes, output,
// prompts, and --json are kixx-dev's own, with no child process to forward
// signals to.
//
// package.json pins kixx-dev to exactly this package's version, so the deep
// import below always meets the entry point it was released with.
import process from 'node:process';


process.argv.splice(2, 0, 'new');

await import('kixx-dev/kixx-dev.js');
