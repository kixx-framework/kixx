import process from 'node:process';
import BundleError from '../lib/bundler/bundle-error.js';
import CloudflareAPIClient from '../lib/cloudflare/cloudflare-api-client.js';
import { renderDeployResult } from '../lib/cloudflare/render-deploy-result.js';
import defaultRunDeploy from '../lib/cloudflare/run-deploy.js';
import { ContentCheckFailedError, formatCheckReport } from '../lib/content/check-content.js';
import * as defaultGit from '../lib/git/repository.js';
import { readForceReason } from '../lib/publishing/force-reason.js';
import PublishingAPIClient from '../lib/publishing/publishing-api-client.js';
import { wrapText } from '../lib/text-wrap.js';


export default class DeployCommand {

    static description = `
        Deploy the checked-out commit to an environment on Cloudflare: its
        code and its content together. When the commit's code is the code
        the site already runs, it publishes the content only and uploads
        nothing. Otherwise it stages the content for a new build, then
        uploads the code. It refuses a working tree with changes, a commit
        that is not pushed to the environment's branch, and a commit that
        does not contain the commit the site is serving.
    `;

    // The project's own Kixx reads its config and its secrets manifest,
    // compiles the content, fingerprints the commit, and says what a build
    // id may be.
    static requiresTooling = true;

    static options = {
        'environment': {
            type: 'string',
            short: 'e',
            description: 'The environment to deploy to, such as production',
        },
        'build-id': {
            type: 'string',
            description: 'Deploy the code as this build, even when the code has not changed; generated when left out. '
                + 'A build id holds only letters, digits, _, ., and -',
        },
        'dry-run': {
            type: 'boolean',
            description: 'Run every check, read the Worker, and write nothing to Cloudflare or the site',
        },
        'force': {
            type: 'boolean',
            description: 'Deploy a commit that does not contain the commit the site is serving; needs --reason',
        },
        'reason': {
            type: 'string',
            description: 'Why --force is used; recorded with the publish',
        },
        'allow-downtime': {
            type: 'boolean',
            description: 'Deploy to a Worker that is broken: one whose running build does not answer (the code is '
                + 'uploaded first, and pages answer 503 until the content is published), or one rolled back to an '
                + 'older version in the Cloudflare dashboard (the code is always uploaded, changed or not, and the upload '
                + 'carries the newest version\'s secrets)',
        },
    };

    #projectDirectory;
    #config;
    #secrets;
    #secretsFilepaths;
    #tooling;
    #output;
    #stderr;
    #env;
    #createClient;
    #createPublishingClient;
    #git;
    #fileSystem;
    #runDeploy;

    constructor(args) {
        const {
            projectDirectory,
            config,
            secrets,
            secretsFilepaths = [],
            tooling,
            output = process.stdout,
            stderr = process.stderr,
            env = process.env,
            createClient = (options) => new CloudflareAPIClient(options),
            createPublishingClient = (options) => new PublishingAPIClient(options),
            git = defaultGit,
            fileSystem,
            runDeploy = defaultRunDeploy,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#config = config;
        this.#secrets = secrets;
        this.#secretsFilepaths = secretsFilepaths;
        this.#tooling = tooling;
        this.#output = output;
        this.#stderr = stderr;
        this.#env = env;
        this.#createClient = createClient;
        this.#createPublishingClient = createPublishingClient;
        this.#git = git;
        this.#fileSystem = fileSystem;
        this.#runDeploy = runDeploy;
    }

    async run(options) {
        // The options first: before any setting is read, any git command,
        // or any request.
        const forceReason = readForceReason(options, 'deploy');

        // The pipeline checks the build id, reads the environment's
        // settings, and turns a Cloudflare authentication failure into a
        // usage error: only there are the credentials' sources known.
        const args = {
            projectDirectory: this.#projectDirectory,
            environment: options?.environment,
            dryRun: options?.['dry-run'] === true,
            force: forceReason !== null,
            allowDowntime: options?.['allow-downtime'] === true,
            tooling: this.#tooling,
            config: this.#config,
            secrets: this.#secrets,
            secretsFilepaths: this.#secretsFilepaths,
            env: this.#env,
            git: this.#git,
            createCloudflareClient: this.#createClient,
            createPublishingClient: this.#createPublishingClient,
            // One line as each phase starts, so a slow deploy doesn't look hung.
            onProgress: (message) => this.#output.write(`${ wrapText(message) }\n`),
            stderr: this.#stderr,
        };

        if (options?.['build-id'] !== undefined) {
            args.buildId = options['build-id'];
        }

        if (forceReason !== null) {
            args.forceReason = forceReason;
        }

        if (this.#fileSystem) {
            args.fileSystem = this.#fileSystem;
        }

        let result;

        try {
            result = await this.#runDeploy(args);
        } catch (error) {
            // The runner prints one line for this error. A CI log must show
            // which files are wrong, so print what `check` prints.
            if (error instanceof ContentCheckFailedError) {
                this.#output.write(`\n${ formatCheckReport(error.data).join('\n') }\n`);
            }

            // Under --json the runner prints no message, and the diagnostics
            // say which import in which file can't be bundled.
            if (error?.code === BundleError.code && Array.isArray(error.data?.diagnostics)) {
                this.#output.write(`\n${ formatDiagnostics(error.data.diagnostics).join('\n') }\n`);
            }

            throw error;
        }

        this.#output.write(`\n${ renderDeployResult(result) }`);

        return result;
    }
}


// One fixed line per problem: never wrapped, so a location can be copied.
function formatDiagnostics(diagnostics) {
    return [
        `The Worker's modules can't be bundled (${ diagnostics.length } ${ diagnostics.length === 1 ? 'problem' : 'problems' }):`,
        ...diagnostics.map(({ importer, specifier, line, column, message }) => {
            const location = `${ importer ?? 'entry' }:${ line }:${ column }`;

            return `  ${ location }${ specifier ? ` import "${ specifier }"` : '' }: ${ message }`;
        }),
    ];
}
