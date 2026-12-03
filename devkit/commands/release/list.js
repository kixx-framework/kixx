import process from 'node:process';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../../lib/environments/resolve-environment.js';
import defaultListHistory, { renderHistory } from '../../lib/publishing/list-history.js';
import PublishingAPIClient from '../../lib/publishing/publishing-api-client.js';


export default class ReleaseListCommand {

    static description = `
        Show what has been published to an environment and what its site is
        serving: the 20 newest Releases, with the live one marked, and the 20
        newest Activations of the build the site runs. An Activation records
        each time the build changed to another Release.
    `;

    // The project's own Kixx says which content contract the server must speak.
    static requiresTooling = true;

    static options = {
        environment: {
            type: 'string',
            short: 'e',
            description: 'The environment to show, such as production',
        },
    };

    #config;
    #secrets;
    #tooling;
    #output;
    #env;
    #createClient;
    #listHistory;

    constructor(args) {
        const {
            config,
            secrets,
            tooling,
            output = process.stdout,
            env = process.env,
            createClient = (options) => new PublishingAPIClient(options),
            listHistory = defaultListHistory,
        } = args ?? {};

        this.#config = config;
        this.#secrets = secrets;
        this.#tooling = tooling;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
        this.#listHistory = listHistory;
    }

    async run(options) {
        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        const history = await this.#listHistory({
            client: this.#createClient({ origin, deployKey }),
            tooling: this.#tooling,
            environment,
            deployKeySource: source,
        });

        const data = { environment: environment.name, origin, ...history };

        this.#output.write(renderHistory(data));

        return data;
    }
}
