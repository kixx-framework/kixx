#!/usr/bin/env node

import process from 'node:process';
import { main } from './cli.js';


main(process.argv.slice(2)).then((exitCode) => {
    // Setting the code, rather than exiting, lets pending output flush.
    process.exitCode = exitCode;
});
