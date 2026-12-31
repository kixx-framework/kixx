import process from 'node:process';
import CloudflareAPIClient from '../../lib/cloudflare/cloudflare-api-client.js';
import { provisionEnvironment } from '../../lib/cloudflare/provision/provision-environment.js';
import { renderProvisionResult } from '../../lib/cloudflare/provision/render-provision-result.js';


export default class CloudflareProvisionCommand {

    static description = `
        Create or verify everything an environment needs on Cloudflare: its
        Worker, its KV namespaces, D1 databases, and R2 buckets, the deploy
        key hash and every required secret, workers.dev, and the custom domain its site origin names.
        Every check runs before the first change, it never deletes or
        replaces anything, and it is safe to run again
    `;

    // The project's own Kixx reads its config and its secrets manifest.
    static requiresTooling = true;

    static options = {
        'environment': {
            type: 'string',
            short: 'e',
            description: 'The environment to provision, such as production',
        },
    };

    #projectDirectory;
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

    async run(options) {
        // A Cloudflare authentication failure becomes a usage error inside:
        // only there are the credentials' sources known.
        const result = await provisionEnvironment({
            projectDirectory: this.#projectDirectory,
            environment: options?.environment,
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

        this.#output.write(`\n${ renderProvisionResult(result) }`);

        return result;
    }
}
