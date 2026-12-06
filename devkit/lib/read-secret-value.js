/**
 * The only way a secret value enters the devkit: from a dotenv file, a
 * masked prompt, or stdin. Never from an argument or an environment
 * variable.
 *
 * Nothing but the returned values holds a secret. Errors, prompts, and every
 * other member name only the file, a line number, and names the caller
 * declared; a dotenv file is parsed quietly, so no line of it is quoted.
 * @module read-secret-value
 */

import path from 'node:path';
import process from 'node:process';

import UsageError from './usage-error.js';
import defaultFileSystem from './file-system.js';
import { parseEnvFile } from './env-file.js';
import { promptForSecretTwice } from './prompt.js';

/**
 * Refuses a value source that can't give a value, before the caller asks
 * Cloudflare anything: a `--dotenv` file that doesn't exist, or a terminal
 * stdin under `--json`, which may not prompt.
 * @param {Object} args
 * @param {string} [args.dotenvPath] - The `--dotenv` file, resolved from `cwd`
 * @param {string} args.cwd - Directory a relative `dotenvPath` is resolved from
 * @param {NodeJS.ReadableStream} [args.input=process.stdin]
 * @param {boolean} [args.json=false] - The run is `--json`
 * @param {import('./file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<void>}
 * @throws {UsageError} When the source can't give a value
 */
export async function checkSecretValueSource(args) {
    const {
        dotenvPath,
        cwd,
        input = process.stdin,
        json = false,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    if (dotenvPath) {
        const filepath = path.resolve(cwd, dotenvPath);

        if (!await fileSystem.isFile(filepath)) {
            throw new UsageError(`No file at ${ filepath } (from --dotenv).`);
        }
        return;
    }

    if (input.isTTY && json) {
        throw new UsageError(
            'A secret value can\'t be prompted for under --json. Pipe it on stdin, or pass --dotenv <file>.',
        );
    }
}

/**
 * Reads one secret's value: from the `--dotenv` file when one is given,
 * else from a masked prompt asked twice when stdin is a terminal, else from
 * stdin read to its end with one trailing line ending removed.
 * @param {Object} args
 * @param {string} args.name - The secret's declared name
 * @param {string} args.environment - The environment's name, for the prompt
 * @param {string} [args.dotenvPath] - The `--dotenv` file, resolved from `cwd`
 * @param {string} args.cwd - Directory a relative `dotenvPath` is resolved from
 * @param {NodeJS.ReadableStream} [args.input=process.stdin]
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Where the prompt is written
 * @param {boolean} [args.json=false] - The run is `--json`, so nothing may prompt
 * @param {import('./file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{ value: string, source: 'dotenv'|'prompt'|'stdin' }>}
 * @throws {UsageError} When there is no value, or it is empty
 */
export async function readSecretValue(args) {
    const {
        name,
        environment,
        dotenvPath,
        cwd,
        input = process.stdin,
        output = process.stdout,
        json = false,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    if (dotenvPath) {
        const filepath = path.resolve(cwd, dotenvPath);
        const values = await readSecretsFile(filepath, fileSystem, { required: true });
        const value = Object.hasOwn(values, name) ? values[name] : '';

        if (value === '') {
            throw new UsageError(`${ filepath } holds no value for ${ name }. Add a line: ${ name }=<value>`);
        }

        return { value, source: 'dotenv' };
    }

    if (input.isTTY) {
        if (json) {
            throw new UsageError(
                `The value of ${ name } can't be prompted for under --json. Pipe it on stdin, or pass --dotenv <file>.`,
            );
        }

        const value = await promptForSecretTwice({ label: promptLabel(name, environment), input, output });
        assertNotEmpty(value, name);

        return { value, source: 'prompt' };
    }

    const value = withoutTrailingLineEnding(await readToEnd(input));

    if (value === '') {
        throw new UsageError(`No value for ${ name } was given on stdin.`);
    }

    return { value, source: 'stdin' };
}

/**
 * Collects several secrets' values for provisioning: from `dotenvPath` (the
 * environment's `.env.<env>.secrets`, which may be absent), then from a
 * masked prompt for each one still missing, in name order, when stdin is a
 * terminal and the run is not `--json`. An empty value in the file counts
 * as missing. A name the file holds that is in neither list is never named.
 * @param {Object} args
 * @param {string[]} args.names - The secrets to collect
 * @param {string[]} args.declaredNames - Every declared name, for `inFile`
 * @param {string} args.environment - The environment's name, for the prompt
 * @param {string} args.dotenvPath - Absolute path of the secrets file
 * @param {NodeJS.ReadableStream} [args.input=process.stdin]
 * @param {NodeJS.WritableStream} [args.output=process.stdout] - Where prompts are written
 * @param {boolean} [args.json=false] - The run is `--json`, so nothing may prompt
 * @param {import('./file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{ values: Object<string, string>, sources: Object<string, 'secrets-file'|'prompt'>, inFile: string[] }>}
 *     `values` and `sources` map each of `names`; `inFile` lists, sorted, the
 *     declared names the file holds a non-empty value for
 * @throws {UsageError} When a value is still missing and there is no terminal to ask,
 *     or the file is malformed
 */
export async function collectSecretValues(args) {
    const {
        names = [],
        declaredNames = [],
        environment,
        dotenvPath,
        input = process.stdin,
        output = process.stdout,
        json = false,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    const values = [];
    const sources = [];

    if (names.length === 0 && declaredNames.length === 0) {
        return freezeResult(values, sources, []);
    }

    const fileValues = await readSecretsFile(dotenvPath, fileSystem, { required: false });
    const fromFile = (name) => (Object.hasOwn(fileValues, name) ? fileValues[name] : '');

    const inFile = declaredNames.filter((name) => fromFile(name) !== '');
    const missing = [];

    for (const name of [ ...names ].sort()) {
        if (fromFile(name) === '') {
            missing.push(name);
        } else {
            values.push([ name, fromFile(name) ]);
            sources.push([ name, 'secrets-file' ]);
        }
    }

    if (missing.length > 0 && (!input.isTTY || json)) {
        const lines = missing.map((name) => `    ${ name }=`).join('\n');

        throw new UsageError(
            `No value for the required secret${ missing.length === 1 ? '' : 's' } ${ missing.join(', ') }. `
            + `Add ${ missing.length === 1 ? 'a line' : 'these lines' } to ${ dotenvPath }, with the values after "=":\n\n${ lines }\n\n`
            + 'Or run this command again in a terminal, without --json, to be asked for each value.',
        );
    }

    for (const name of missing) {
        // One at a time: each prompt reads the terminal until its line ends.
        // eslint-disable-next-line no-await-in-loop
        const value = await promptForSecretTwice({ label: promptLabel(name, environment), input, output });
        assertNotEmpty(value, name);

        values.push([ name, value ]);
        sources.push([ name, 'prompt' ]);
    }

    return freezeResult(values, sources, inFile);
}

// Resolves the file's values, or none for an absent optional file. Parsed
// quietly: an error names the file and the line number, never a line.
async function readSecretsFile(filepath, fileSystem, { required }) {
    let text;
    try {
        text = await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause?.code === 'ENOENT' && !required) {
            return Object.create(null);
        }
        throw new UsageError(`Unable to read ${ filepath }.`, { cause });
    }

    return parseEnvFile(text, filepath, { reservedNames: [], quiet: true });
}

function promptLabel(name, environment) {
    return `Value of ${ name } for ${ environment }`;
}

function assertNotEmpty(value, name) {
    if (value === '') {
        throw new UsageError(`The value of ${ name } can't be empty.`);
    }
}

async function readToEnd(input) {
    const decoder = new TextDecoder();
    let text = '';

    for await (const chunk of input) {
        text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    }

    return text + decoder.decode();
}

function withoutTrailingLineEnding(value) {
    if (value.endsWith('\r\n')) {
        return value.slice(0, -2);
    }
    if (value.endsWith('\n')) {
        return value.slice(0, -1);
    }
    return value;
}

function freezeResult(values, sources, inFile) {
    return Object.freeze({
        values: Object.freeze(Object.fromEntries(values)),
        sources: Object.freeze(Object.fromEntries(sources)),
        inFile: Object.freeze([ ...inFile ].sort()),
    });
}
