import process from 'node:process';
import { locatePayload as defaultLocatePayload } from '../lib/payload/locate-payload.js';
import { addPlugin } from '../lib/plugins/add-plugin.js';
import { wrapText } from '../lib/text-wrap.js';


export default class AddCommand {

    static description = `
        Install a plugin, and every plugin it depends on, from this kixx-dev
        into the project: copy it to plugins/, rewrite the generated files,
        name its Cloudflare resources in every environment of
        cloudflare-config.jsonc, and record it in kixx.lock.json. Never
        writes into a plugin directory that exists, and is safe to run again
    `;

    // The project's own validator and generator decide whether it can take
    // the plugin, and write the generated files.
    static requiresTooling = true;

    static positionals = [
        { name: 'plugin', description: 'Name of the plugin to install, such as doc-store' },
    ];

    #projectDirectory;
    #tooling;
    #output;
    #locatePayload;
    #fileSystem;

    constructor(args) {
        const {
            projectDirectory,
            tooling,
            output = process.stdout,
            locatePayload = defaultLocatePayload,
            fileSystem,
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#tooling = tooling;
        this.#output = output;
        this.#locatePayload = locatePayload;
        this.#fileSystem = fileSystem;
    }

    // It takes no options of its own.
    async run(_options, positionals) {
        const result = await addPlugin({
            projectDirectory: this.#projectDirectory,
            plugin: positionals?.plugin,
            payload: await this.#locatePayload(),
            tooling: this.#tooling,
            fileSystem: this.#fileSystem,
        });

        this.#output.write(formatResult(result));

        return result;
    }
}


function formatResult({ plugin, kixxVersion, plugins, files, config, nextSteps, warnings }) {
    const installed = plugins.filter(({ action }) => action === 'installed').map(({ name }) => name);
    const isChanged = installed.length > 0 || files.some(({ action }) => action !== 'unchanged');

    const blocks = [];

    if (installed.length > 0) {
        blocks.push(wrapText(
            `Installed the ${ joinNames(installed) } ${ installed.length === 1 ? 'plugin' : 'plugins' } `
            + `for Kixx ${ kixxVersion }.`,
        ));
    } else {
        blocks.push(wrapText(
            `The "${ plugin }" plugin is already installed. `
            + (isChanged ? 'Its files were left as they are.' : 'Nothing changed.'),
        ));
    }

    if (isChanged) {
        blocks.push([
            ...plugins.map(({ name, version, action, fileCount }) => {
                return `  ${ action.padEnd(9) }  plugins/${ name }  (version ${ version }, ${ fileCount } ${ fileCount === 1 ? 'file' : 'files' })`;
            }),
            ...files.map(({ path, action }) => `  ${ action.padEnd(9) }  ${ path }`),
        ].join('\n'));
    }

    // One block for each config file, though only one is written today.
    for (const file of new Set(config.map((member) => member.file))) {
        blocks.push([
            `Added to ${ file }:`,
            ...config
                .filter((member) => member.file === file)
                .map(({ environment, path, value }) => `  environments.${ environment }.${ path }: ${ JSON.stringify(value) }`),
        ].join('\n'));
    }

    if (nextSteps.length > 0) {
        blocks.push('Next:');
    }

    for (const step of nextSteps) {
        // A step is an instruction, then its lines. A line stays on one
        // line, however long, so it can be copied.
        const [ instruction, ...lines ] = step.split('\n');

        blocks.push([ wrapText(instruction), ...lines ].join('\n'));
    }

    for (const warning of warnings) {
        blocks.push(wrapText(`Note: ${ warning }`));
    }

    return `${ blocks.join('\n\n') }\n`;
}

function joinNames(names) {
    return names.length < 3 ? names.join(' and ') : `${ names.slice(0, -1).join(', ') }, and ${ names.at(-1) }`;
}
