import path from 'node:path';
import process from 'node:process';
import { renderPage } from '../lib/inspect/render-page.js';


const DEFAULT_BASE_TEMPLATE = 'default.html';
const DEFAULT_ENVIRONMENT = 'development';


export default class RenderCommand {

    static description = `
        Print the HTML the project's working tree renders for one page, such
        as "/" or "/about". It boots the app in this process without
        listening and runs no route handler, so it shows what the content
        renders to on a first visit. It needs what "kixx-dev dev" needs: the
        generated files, the config, and any required secret.
    `;

    static requiresTooling = true;

    static positionals = [
        { name: 'path', description: 'URL path of the page, starting with "/"' },
    ];

    static options = {
        'base-template': {
            type: 'string',
            description: `Base template to render the page in (default ${ DEFAULT_BASE_TEMPLATE })`,
        },
        'environment': {
            type: 'string',
            short: 'e',
            description: `Application environment (default ${ DEFAULT_ENVIRONMENT })`,
        },
        'dotenv': {
            type: 'string',
            description: 'Dotenv file the app reads, relative to the current directory',
        },
    };

    #projectDirectory;
    #tooling;
    #cwd;
    #output;
    #stderr;
    #env;

    constructor(args) {
        const {
            projectDirectory,
            tooling,
            cwd = process.cwd(),
            output = process.stdout,
            stderr = process.stderr,
            env = process.env,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#tooling = tooling;
        this.#cwd = cwd;
        this.#output = output;
        this.#stderr = stderr;
        this.#env = env;
    }

    async run(options, positionals) {
        // The app's boot code resolves a relative path against the process's
        // working directory, which need not be the one the user is in.
        const dotenv = options?.dotenv ? path.resolve(this.#cwd, options.dotenv) : undefined;

        const page = await renderPage({
            projectDirectory: this.#projectDirectory,
            loadApplication: this.#tooling.loadApplication,
            path: positionals?.path,
            baseTemplate: options?.['base-template'] || DEFAULT_BASE_TEMPLATE,
            environment: options?.environment || DEFAULT_ENVIRONMENT,
            dotenv,
            processEnv: this.#env,
            stderr: this.#stderr,
        });

        // The HTML and nothing else, so it can be piped to a file.
        this.#output.write(page.html);

        return page;
    }
}
