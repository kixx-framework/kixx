import process from 'node:process';
import { listEnvironments } from '../../lib/environments/resolve-environment.js';
import formatTable from '../../lib/format-table.js';


export default class EnvListCommand {

    static description = 'List the project\'s environments, each with the git branch it deploys and its site origin';

    static requiresProject = true;

    #config;
    #output;

    constructor(args) {
        const {
            config,
            output = process.stdout,
        } = args ?? {};

        this.#config = config;
        this.#output = output;
    }

    async run() {
        const { environments } = listEnvironments({ config: this.#config });

        const rows = [ [ 'NAME', 'BRANCH', 'SITE ORIGIN' ] ];

        for (const { name, branch, origin } of environments) {
            rows.push([ name, branch ?? 'no branch recorded', origin ?? 'no site origin recorded' ]);
        }

        this.#output.write(formatTable(rows));

        return { environments };
    }
}

