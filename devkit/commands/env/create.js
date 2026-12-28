import process from 'node:process';
import { createEnvironment } from '../../lib/environments/create-environment.js';
import { wrapText } from '../../lib/text-wrap.js';


export default class EnvCreateCommand {

    static description = `
        Set up an environment in the project's files: record its git branch
        and site origin, add it to the app's config files, and create its
        .env file. Runs no git command, never overwrites a recorded value,
        and is safe to run again
    `;

    // The project's own parser reads its config files, and its manifests
    // say which Cloudflare resources its plugins declare.
    static requiresTooling = true;

    static positionals = [
        { name: 'name', description: 'Environment name, such as staging: lowercase letters, digits, and hyphens' },
    ];

    static options = {
        branch: {
            type: 'string',
            description: 'Git branch the environment deploys; default the environment\'s name, or main for production',
        },
        origin: {
            type: 'string',
            description: 'Site origin, such as https://staging.example.com',
        },
    };

    #projectDirectory;
    #tooling;
    #output;
    #fileSystem;

    constructor(args) {
        const {
            projectDirectory,
            tooling,
            output = process.stdout,
            fileSystem,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#tooling = tooling;
        this.#output = output;
        this.#fileSystem = fileSystem;
    }

    async run(options, positionals) {
        const result = await createEnvironment({
            projectDirectory: this.#projectDirectory,
            name: positionals?.name,
            branch: options?.branch,
            origin: options?.origin,
            tooling: this.#tooling,
            fileSystem: this.#fileSystem,
        });

        this.#output.write(formatResult(result));

        return result;
    }
}


function formatResult({ name, branch, origin, files, nextSteps, warnings }) {
    const blocks = [
        wrapText(`Environment "${ name }": branch ${ branch }, ${ origin ? `site origin ${ origin }` : 'no site origin recorded' }.`),
        files.map(({ path, action }) => `  ${ action.padEnd(9) }  ${ path }`).join('\n'),
        'Next:',
    ];

    for (const step of nextSteps) {
        // A step is an instruction, then its commands. A command stays on
        // one line, however long, so it can be copied.
        const [ instruction, ...commands ] = step.split('\n');

        blocks.push([ wrapText(instruction), ...commands ].join('\n'));
    }

    for (const warning of warnings) {
        blocks.push(wrapText(`Note: ${ warning }`));
    }

    return `${ blocks.join('\n\n') }\n`;
}
