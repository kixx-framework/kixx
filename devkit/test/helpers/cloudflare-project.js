/**
 * A Cloudflare project for command tests: the skeleton's
 * `cloudflare-config.jsonc` with a recorded account id, core's installation,
 * and stand-ins for the project tooling a Cloudflare command loads.
 * `runCloudflareCommand()` runs the real command line in a temporary
 * project, with one command class swapped for a subclass that talks to a
 * fake account and reads a stand-in process environment.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import commands, { groups } from '../../commands/index.js';
import runCli from '../../lib/run-cli.js';
import captureOutput from './capture-output.js';
import { parseJsonc, parseSecretsManifest } from './fake-parsers.js';
import { withTemporaryDirectory, writeProjectMarker } from './temporary-project.js';


export const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

export const CLOUDFLARE_CONFIG_TEXT = `{
    "name": "my-site",
    // Your Cloudflare account id.
    "accountId": "${ ACCOUNT_ID }",
    "environments": {
        "production": {
            "WORKER": { "name": "my-site" },
            "KEY_VALUE_STORE": {
                "namespaceName": "my-site-key-value-store",
                "namespaceId": "replace-with-key-value-namespace-id"
            },
            "CONTENT_STORE": {
                "kvNamespace": {
                    "namespaceName": "my-site-content-store",
                    "namespaceId": "replace-with-content-namespace-id"
                }
            }
        }
    }
}
`;

const INSTALLATION = Object.freeze({
    kvNamespaces: [
        { owner: 'kixx', config: 'KEY_VALUE_STORE' },
        { owner: 'kixx', config: 'CONTENT_STORE.kvNamespace' },
    ],
    durableObjects: [
        { owner: 'kixx', className: 'ContentAddressableIndexStore', module: 'x.js', config: 'CONTENT_STORE.durableObject' },
    ],
    targets: {
        cloudflare: {
            configDefaults: {
                KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                CONTENT_STORE: {
                    kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
                    durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
                },
            },
        },
    },
});

/**
 * Stand-ins for the project's own modules, with core's semantics for what
 * these tests use.
 * @type {Object}
 */
export const CLOUDFLARE_TOOLING = Object.freeze({
    tooling: {
        parseJsonc,
        parseSecretsManifest,
        readInstallation: async () => INSTALLATION,
    },
    createProjectFileSystem: (directory) => ({ directory }),
    loadConfigReader: async () => ({
        readConfig: (config, environment, { defaults }) => ({ env: mergeRecords(defaults, config.environments[environment]) }),
    }),
    loadSecretNames: async () => ({
        compareSecretNames: ({ manifest, liveNames }) => ({
            missing: [ ...manifest.required, ...manifest.requiredOutsideDevelopment ].filter((name) => !liveNames.includes(name)).sort(),
            extra: [],
        }),
    }),
});

/**
 * @param {Object} args
 * @param {string[]} args.argv
 * @param {string} args.commandName - The command to swap, such as "secrets set"
 * @param {Object} args.account - The fake account the command talks to
 * @param {Object<string, string>} args.env - The stand-in process environment
 * @param {string} args.manifest - `example.env.secrets`
 * @param {Object<string, string>} [args.files] - More files, by path from the project root
 * @param {boolean} [args.cloudflareConfig=true] - Write `cloudflare-config.jsonc`
 * @param {Readable} [args.stdin] - Defaults to an empty stream that is not a terminal
 * @param {Object} [args.tooling] - The project tooling bag; defaults to `CLOUDFLARE_TOOLING`
 * @returns {Promise<{ code: number, stdout: string, stderr: string, files: Object<string, ?string> }>}
 *     `files` holds `.kixx/config.json` and `.kixx/secrets.json` after the run, or null
 */
export async function runCloudflareCommand(args) {
    const { argv, commandName, account, env, manifest, files = {}, cloudflareConfig = true, stdin = Readable.from([]) } = args;
    const tooling = args.tooling ?? CLOUDFLARE_TOOLING;
    const Base = commands[commandName];

    class Command extends Base {
        constructor(commandArgs) {
            super({ ...commandArgs, env, createClient: () => account });
        }
    }

    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));

        if (cloudflareConfig) {
            await fsp.writeFile(path.join(project, 'cloudflare-config.jsonc'), CLOUDFLARE_CONFIG_TEXT);
        }

        await fsp.writeFile(path.join(project, 'example.env.secrets'), manifest);

        for (const [ name, text ] of Object.entries(files)) {
            const filepath = path.join(project, name);

            // eslint-disable-next-line no-await-in-loop
            await fsp.mkdir(path.dirname(filepath), { recursive: true });
            // eslint-disable-next-line no-await-in-loop
            await fsp.writeFile(filepath, text);
        }

        const stdout = captureOutput();
        const stderr = captureOutput();

        const code = await runCli({
            argv,
            cwd: project,
            homeDirectory: path.join(directory, 'home'),
            stdout,
            stderr,
            stdin,
            commands: { ...commands, [commandName]: Command },
            groups,
            version: '7.0.0',
            async loadProjectTooling() {
                return tooling;
            },
        });

        const read = (name) => fsp.readFile(path.join(project, name), 'utf8').catch(() => null);

        return {
            code,
            stdout: stdout.chunks.join(''),
            stderr: stderr.chunks.join(''),
            files: { '.kixx/config.json': await read('.kixx/config.json'), '.kixx/secrets.json': await read('.kixx/secrets.json') },
        };
    });
}

function mergeRecords(base, override) {
    const result = { ...base };

    for (const [ key, value ] of Object.entries(override ?? {})) {
        const isObject = value && typeof value === 'object' && !Array.isArray(value);
        result[key] = isObject && result[key] && typeof result[key] === 'object' ? mergeRecords(result[key], value) : value;
    }

    return result;
}
