import path from 'node:path';
import process from 'node:process';
import defaultFileSystem from '../lib/file-system.js';
import { locatePayload as defaultLocatePayload } from '../lib/payload/locate-payload.js';
import defaultLoadProjectTooling from '../lib/project/load-project-tooling.js';
import * as defaultPrompts from '../lib/prompt.js';
import { runProcess as defaultRunProcess } from '../lib/run-process.js';
import {
    DEFAULT_PRESET,
    DEFAULT_TARGETS,
    DEFAULT_THEME,
    createProject,
} from '../lib/scaffold/create-project.js';


export default class NewCommand {

    static description = `
        Scaffold a project: the app skeleton, vendored Kixx core, the 2027
        Theme, the generated files, and kixx.lock.json. It makes the initial
        commit on main, installs the dev dependencies (npm install on
        Node.js, deno install on Deno), and pushes when given a repository.
        In a terminal it asks for the targets and the repository; --yes,
        --json, or a stdin that isn't a terminal takes the defaults.
    `;

    static positionals = [
        { name: 'dir', description: 'Directory to create the project in; must not exist or must be empty' },
    ];

    static options = {
        preset: {
            type: 'string',
            description: `What to scaffold; only ${ DEFAULT_PRESET } in this version`,
        },
        theme: {
            type: 'string',
            description: `The starter theme; only ${ DEFAULT_THEME } in this version`,
        },
        targets: {
            type: 'string',
            description: `Deploy targets: both, cloudflare, or node; default ${ DEFAULT_TARGETS }`,
        },
        repository: {
            type: 'string',
            description: 'A git remote URL to set as origin and push main to',
        },
        yes: {
            type: 'boolean',
            short: 'y',
            description: 'Accept the defaults without asking',
        },
        install: {
            type: 'boolean',
            default: true,
            description: 'Install the dev dependencies; --no-install skips it',
        },
    };

    #cwd;
    #json;
    #input;
    #output;
    #stdout;
    #stderr;
    #collaborators;

    constructor(args) {
        const {
            cwd = process.cwd(),
            json = false,
            input = process.stdin,
            output = process.stdout,
            stdout = process.stdout,
            stderr = process.stderr,
            locatePayload = defaultLocatePayload,
            loadProjectTooling = defaultLoadProjectTooling,
            runProcess = defaultRunProcess,
            fileSystem = defaultFileSystem,
            prompts = defaultPrompts,
            isDeno = Boolean(process.versions.deno),
            execPath = process.execPath,
        } = args ?? {};

        this.#cwd = cwd;
        this.#json = json;
        this.#input = input;
        this.#output = output;
        this.#stdout = stdout;
        this.#stderr = stderr;
        this.#collaborators = { locatePayload, loadProjectTooling, runProcess, fileSystem, prompts, isDeno, execPath };
    }

    async run(options, positionals) {
        return createProject({
            directory: path.resolve(this.#cwd, positionals.dir),
            displayDirectory: positionals.dir,
            preset: options.preset,
            theme: options.theme,
            targets: options.targets,
            repository: options.repository,
            yes: options.yes === true,
            json: this.#json,
            install: options.install !== false,
            input: this.#input,
            output: this.#output,
            stdout: this.#stdout,
            stderr: this.#stderr,
            ...this.#collaborators,
        });
    }
}
