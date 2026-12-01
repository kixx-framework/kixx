import os from 'node:os';
import process from 'node:process';
import commands, { groups } from './commands/index.js';
import loadProjectTooling from './lib/project/load-project-tooling.js';
import runCli from './lib/run-cli.js';


/**
 * Runs the kixx-dev CLI against this process. It is exported as
 * `kixx-dev/cli` so `create-kixx` can run `kixx-dev new` in process.
 *
 * Everything else lives in lib/run-cli.js, which takes its streams as
 * arguments. This file and the two entry files that call it (kixx-dev.js and
 * create-kixx's bin) are the only ones that touch the process's own.
 *
 * It never exits and never sets process.exitCode: the caller does, so
 * pending output can flush first.
 *
 * @param {string[]} argv - The command line, without the runtime and script
 * @returns {Promise<number>} The exit code
 */
export async function main(argv) {
    return await runCli({
        argv,
        cwd: process.cwd(),
        homeDirectory: os.homedir(),
        stdout: process.stdout,
        stderr: process.stderr,
        stdin: process.stdin,
        commands,
        groups,
        loadProjectTooling,
    });
}
