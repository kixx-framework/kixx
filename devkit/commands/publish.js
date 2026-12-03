import process from 'node:process';
import { ContentCheckFailedError, formatCheckReport } from '../lib/content/check-content.js';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../lib/environments/resolve-environment.js';
import * as defaultGit from '../lib/git/repository.js';
import PublishingAPIClient from '../lib/publishing/publishing-api-client.js';
import { renderPublishResult } from '../lib/publishing/render-publish-result.js';
import defaultRunPublish from '../lib/publishing/run-publish.js';
import { wrapText } from '../lib/text-wrap.js';
import UsageError from '../lib/usage-error.js';
import { isString } from '../lib/vendor/kixx-assert/mod.js';


// The server's limit on the reason recorded with an override.
const MAX_REASON_LENGTH = 2000;

// The server's limit on the build id a Release records. What a build id may
// hold is the project's own rule: see #checkBuildId().
const MAX_BUILD_ID_LENGTH = 256;

// The words for the project's rule. Only these change if the rule does.
const BUILD_ID_CHARACTERS = 'A build id holds only letters, digits, "_", ".", and "-"';


export default class PublishCommand {

    static description = `
        Publish the content of the checked-out commit to an environment: to
        the build the site runs, or, with --build-id, staged for a build that
        goes live when the server starts with that BUILD_ID. It refuses a
        working tree with changes, a commit that is not pushed to the
        environment's branch, a commit that does not contain the commit the
        site is serving, and, without --build-id, a commit whose code differs
        from the running build's.
    `;

    // The project's own Kixx compiles the content, fingerprints the commit,
    // and says what a build id may be.
    static requiresTooling = true;

    static options = {
        'environment': {
            type: 'string',
            short: 'e',
            description: 'The environment to publish to, such as production',
        },
        'build-id': {
            type: 'string',
            description: 'Stage the content for this build, and record the commit\'s code as the build\'s. '
                + 'A build id holds only letters, digits, _, ., and -',
        },
        'dry-run': {
            type: 'boolean',
            description: 'Run every check and write nothing',
        },
        'force': {
            type: 'boolean',
            description: 'Publish a commit that does not contain the commit the site is serving; needs --reason',
        },
        'reason': {
            type: 'string',
            description: 'Why --force is used; recorded with the publish',
        },
    };

    #projectDirectory;
    #config;
    #secrets;
    #tooling;
    #output;
    #stderr;
    #env;
    #createClient;
    #git;
    #runPublish;

    constructor(args) {
        const {
            projectDirectory,
            config,
            secrets,
            tooling,
            output = process.stdout,
            stderr = process.stderr,
            env = process.env,
            createClient = (options) => new PublishingAPIClient(options),
            git = defaultGit,
            runPublish = defaultRunPublish,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#config = config;
        this.#secrets = secrets;
        this.#tooling = tooling;
        this.#output = output;
        this.#stderr = stderr;
        this.#env = env;
        this.#createClient = createClient;
        this.#git = git;
        this.#runPublish = runPublish;
    }

    async run(options) {
        const buildId = options?.['build-id'];

        // The options, then the settings: all of it before any git command
        // or request.
        const forceReason = readForceReason(options);

        if (buildId !== undefined) {
            await this.#checkBuildId(buildId);
        }

        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        const args = {
            projectDirectory: this.#projectDirectory,
            tooling: this.#tooling,
            environment,
            client: this.#createClient({ origin, deployKey }),
            git: this.#git,
            dryRun: options?.['dry-run'] === true,
            force: forceReason !== null,
            deployKeySource: source,
            // One line as each phase starts, so a slow publish doesn't look hung.
            onProgress: (message) => this.#output.write(`${ wrapText(message) }\n`),
            stderr: this.#stderr,
        };

        if (buildId !== undefined) {
            args.buildId = buildId;
        }

        if (forceReason !== null) {
            args.forceReason = forceReason;
        }

        let result;

        try {
            result = await this.#runPublish(args);
        } catch (error) {
            // The runner prints one line for this error. A CI log must show
            // which files are wrong, so print what `check` prints.
            if (error instanceof ContentCheckFailedError) {
                this.#output.write(`\n${ formatCheckReport(error.data).join('\n') }\n`);
            }

            throw error;
        }

        this.#output.write(`\n${ renderPublishResult(result) }`);

        return result;
    }

    // The project's own Kixx is the authority on what a build id may hold:
    // it is the rule its server checks BUILD_ID with when it starts. This
    // holds no character check of its own, only the length a Release can
    // record.
    async #checkBuildId(buildId) {
        if (buildId.length > MAX_BUILD_ID_LENGTH) {
            throw new UsageError(
                `The --build-id value is ${ buildId.length } characters long, and the server records a build id of `
                + `at most ${ MAX_BUILD_ID_LENGTH }. Choose a shorter one. ${ BUILD_ID_CHARACTERS }.`,
            );
        }

        const { isValidBuildId } = await this.#tooling.loadBuildId();

        if (!isValidBuildId(buildId)) {
            throw new UsageError(
                `The --build-id value ${ JSON.stringify(buildId) } is not a build id. ${ BUILD_ID_CHARACTERS }, with `
                + 'no dot at the start and no two dots in a row. The server refuses to start with any other build '
                + 'id, so content staged under this one could never go live.',
            );
        }
    }
}


// Resolves the reason to record with an override, or null without --force.
function readForceReason(options) {
    const force = options?.force === true;
    const reason = options?.reason;

    if (!force) {
        if (reason !== undefined) {
            throw new UsageError(
                'The --reason option goes with --force: it says why a publish overrides the check that the commit '
                + 'contains the commit the site is serving. Add --force, or leave --reason out.',
            );
        }

        return null;
    }

    if (!isString(reason) || reason.trim() === '') {
        throw new UsageError(
            'The --force option needs --reason "<why>": the reason is recorded with the publish.',
        );
    }

    if (reason.trim().length > MAX_REASON_LENGTH) {
        throw new UsageError(
            `The --reason value is ${ reason.trim().length } characters long. The server records at most `
            + `${ MAX_REASON_LENGTH }. Shorten it.`,
        );
    }

    return reason.trim();
}
