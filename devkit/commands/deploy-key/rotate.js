import process from 'node:process';
import CloudflareAPIClient from '../../lib/cloudflare/cloudflare-api-client.js';
import { rotateDeployKey } from '../../lib/cloudflare/rotate-deploy-key.js';
import { wrapText } from '../../lib/text-wrap.js';


export default class DeployKeyRotateCommand {

    static description = `
        Replace an environment's deploy key on Cloudflare: make a new key,
        save it in the git-ignored .kixx/secrets.json, and set its hash on
        the Worker. The old key stops working. The key is never printed:
        read it from the file
    `;

    // The project's own Kixx makes the key, and reads its config and its
    // secrets manifest.
    static requiresTooling = true;

    static options = {
        'environment': {
            type: 'string',
            short: 'e',
            description: 'The environment whose deploy key to replace, such as production',
        },
    };

    #projectDirectory;
    #config;
    #secrets;
    #secretsFilepaths;
    #tooling;
    #output;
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
            output = process.stdout,
            env = process.env,
            createClient = (options) => new CloudflareAPIClient(options),
            fileSystem,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#config = config;
        this.#secrets = secrets;
        this.#secretsFilepaths = secretsFilepaths;
        this.#tooling = tooling;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
        this.#fileSystem = fileSystem;
    }

    async run(options) {
        // A Cloudflare authentication failure becomes a usage error inside:
        // only there are the credentials' sources known.
        const result = await rotateDeployKey({
            projectDirectory: this.#projectDirectory,
            environment: options?.environment,
            tooling: this.#tooling,
            config: this.#config,
            secrets: this.#secrets,
            secretsFilepaths: this.#secretsFilepaths,
            env: this.#env,
            createClient: this.#createClient,
            fileSystem: this.#fileSystem,
        });

        this.#output.write(`${ describeResult(result).map((paragraph) => wrapText(paragraph)).join('\n\n') }\n`);

        return result;
    }
}


// Never the key, and never its hash.
function describeResult(result) {
    const { environment, worker, action, versionId, deployed, readBackFailed, savedTo, environmentVariableSet } = result;

    const done = `Made a new deploy key for the "${ environment }" environment and saved it in ${ savedTo }, at `
        + `app.environments.${ environment }.deployKey. Its hash ${ action === 'replaced' ? 'replaced' : 'was added as' } `
        + `DEPLOY_KEY_HASH on the ${ worker } Worker.`;

    const paragraphs = [];

    if (readBackFailed) {
        paragraphs.push(
            `${ done } Reading the Worker's versions afterwards failed, so kixx-dev can't say whether the new version `
            + 'is serving. The hash is set: don\'t run this again. Check the Worker\'s deployments in the Cloudflare '
            + 'dashboard.',
        );
    } else if (deployed) {
        paragraphs.push(
            `${ done } The Worker's new version, ${ versionId }, is serving: `
            + `${ action === 'replaced' ? 'the old key stops working' : 'the key works' } once Cloudflare serves that `
            + 'version everywhere, in a few seconds.',
        );
    } else {
        paragraphs.push(
            `${ done } The Worker's new version, ${ versionId }, isn't serving yet: the new key takes effect at the `
            + 'next deploy, and secret changes are refused until then.',
        );
    }

    paragraphs.push(
        `Update KIXX_DEPLOY_KEY wherever it is stored, such as your CI secrets, with the key in ${ savedTo }. `
        + 'The key is not printed.',
    );

    if (environmentVariableSet) {
        paragraphs.push(
            'KIXX_DEPLOY_KEY is set in this shell and still holds the old key. It wins over the file: unset it or '
            + 'replace it.',
        );
    }

    return paragraphs;
}
