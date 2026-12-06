import process from 'node:process';
import CloudflareAPIClient from '../../lib/cloudflare/cloudflare-api-client.js';
import { setWorkerSecret } from '../../lib/cloudflare/set-worker-secret.js';
import { wrapText } from '../../lib/text-wrap.js';


export default class SecretsSetCommand {

    static description = `
        Add or replace one of the app's declared secrets on an environment's
        Worker. The value comes from stdin, a masked prompt, or --dotenv,
        never from the command line
    `;

    // The project's own Kixx reads its config and its secrets manifest.
    static requiresTooling = true;

    // A value typed after the name must never reach an error message.
    static secretArguments = true;

    static positionals = [
        { name: 'name', description: 'The secret\'s name, as example.env.secrets declares it. Never its value' },
    ];

    static options = {
        'environment': {
            type: 'string',
            short: 'e',
            description: 'The environment whose Worker gets the secret, such as production',
        },
        'dotenv': {
            type: 'string',
            description: 'Read the value from NAME=value in this file, such as .env.production.secrets',
        },
    };

    // `rotate` replaces only.
    static mode = 'set';

    #projectDirectory;
    #cwd;
    #config;
    #secrets;
    #secretsFilepaths;
    #tooling;
    #input;
    #output;
    #json;
    #env;
    #createClient;
    #fileSystem;

    constructor(args) {
        const {
            projectDirectory,
            cwd = process.cwd(),
            config,
            secrets,
            secretsFilepaths = [],
            tooling,
            input = process.stdin,
            output = process.stdout,
            json = false,
            env = process.env,
            createClient = (options) => new CloudflareAPIClient(options),
            fileSystem,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#cwd = cwd;
        this.#config = config;
        this.#secrets = secrets;
        this.#secretsFilepaths = secretsFilepaths;
        this.#tooling = tooling;
        this.#input = input;
        this.#output = output;
        this.#json = json;
        this.#env = env;
        this.#createClient = createClient;
        this.#fileSystem = fileSystem;
    }

    async run(options, positionals) {
        const result = await setWorkerSecret({
            mode: this.constructor.mode,
            name: positionals?.name,
            projectDirectory: this.#projectDirectory,
            environment: options?.environment,
            dotenvPath: options?.dotenv,
            cwd: this.#cwd,
            tooling: this.#tooling,
            config: this.#config,
            secrets: this.#secrets,
            secretsFilepaths: this.#secretsFilepaths,
            env: this.#env,
            input: this.#input,
            output: this.#output,
            json: this.#json,
            createClient: this.#createClient,
            fileSystem: this.#fileSystem,
        });

        this.#output.write(`${ wrapText(describeResult(result)) }\n`);

        return result;
    }
}


// Never the value.
function describeResult({ environment, worker, name, action, versionId, deployed }) {
    const done = `${ action === 'added' ? 'Added' : 'Replaced' } ${ name } on the ${ worker } Worker of the "${ environment }" environment.`;

    if (deployed) {
        return `${ done } Its new version, ${ versionId }, is serving.`;
    }

    if (deployed === null) {
        return `${ done } Reading the Worker's versions afterwards failed, so kixx-dev can't say whether the new `
            + 'version is serving. The secret is set: don\'t run this again. Check the Worker\'s deployments in the '
            + 'Cloudflare dashboard.';
    }

    return `${ done } Its new version, ${ versionId }, isn't serving yet: the secret takes effect at the next deploy, `
        + 'and secret changes are refused until then.';
}
