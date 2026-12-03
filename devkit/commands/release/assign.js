import process from 'node:process';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../../lib/environments/resolve-environment.js';
import PublishingAPIClient from '../../lib/publishing/publishing-api-client.js';
import defaultRunRollback, { ROLLBACK_WARNING, renderRollbackResult } from '../../lib/publishing/run-rollback.js';


export default class ReleaseAssignCommand {

    static description = `
        Emergency rollback: point the build an environment's site runs back
        at a Release that build served before. It changes nothing in git, so
        git is then ahead of the site: to make the rollback last, revert the
        change in git, push, and publish. A Release the running build never
        served is refused.
    `;

    // The project's own Kixx says which content contract the server must speak.
    static requiresTooling = true;

    static positionals = [
        { name: 'release-id', description: 'The Release to go back to; "kixx-dev release list" shows each id' },
    ];

    static options = {
        environment: {
            type: 'string',
            short: 'e',
            description: 'The environment to roll back, such as production',
        },
    };

    #config;
    #secrets;
    #tooling;
    #output;
    #env;
    #createClient;
    #runRollback;

    constructor(args) {
        const {
            config,
            secrets,
            tooling,
            output = process.stdout,
            env = process.env,
            createClient = (options) => new PublishingAPIClient(options),
            runRollback = defaultRunRollback,
        } = args ?? {};

        this.#config = config;
        this.#secrets = secrets;
        this.#tooling = tooling;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
        this.#runRollback = runRollback;
    }

    async run(options, positionals) {
        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        const result = await this.#runRollback({
            tooling: this.#tooling,
            environment,
            client: this.#createClient({ origin, deployKey }),
            releaseId: positionals?.['release-id'],
            deployKeySource: source,
        });

        this.#output.write(renderRollbackResult(result));

        // A build that already served the Release was not rolled back.
        return { ...result, warning: result.unchanged ? null : ROLLBACK_WARNING };
    }
}
