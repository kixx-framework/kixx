import process from 'node:process';
import { removePlugin } from '../lib/plugins/remove-plugin.js';
import { wrapText } from '../lib/text-wrap.js';


export default class RemoveCommand {

    static description = `
        Remove a plugin from the project: delete plugins/<name>/, rewrite the
        generated files, and take the plugin out of kixx.lock.json. Refuses
        while another plugin depends on it, and while its files differ from
        kixx.lock.json unless --force is given. Leaves its config sections,
        stored data, Cloudflare resources, and secrets as they are, and
        lists them
    `;

    // The project's own validator and generator say what depends on the
    // plugin and what it declared, check the installation without it, and
    // write the generated files.
    static requiresTooling = true;

    static positionals = [
        { name: 'plugin', description: 'Name of the plugin to remove, such as doc-store' },
    ];

    static options = {
        force: {
            type: 'boolean',
            description: 'Delete the plugin\'s files though they differ from kixx.lock.json; never overrides a plugin that depends on it',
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
        const result = await removePlugin({
            projectDirectory: this.#projectDirectory,
            plugin: positionals?.plugin,
            force: options?.force === true,
            tooling: this.#tooling,
            fileSystem: this.#fileSystem,
        });

        this.#output.write(formatResult(result));

        return result;
    }
}


function formatResult({ plugin, version, removedFiles, files, remains, nextSteps, warnings }) {
    const directory = `plugins/${ plugin }`;
    const isDirectoryGone = removedFiles === 0;

    const blocks = [
        wrapText(
            `Removed the ${ plugin } plugin${ version === null ? '' : ` (version ${ version })` }.`
            + (isDirectoryGone ? ` It had no files in ${ directory }/.` : ''),
        ),
        [
            ...(isDirectoryGone ? [] : [ `  ${ 'removed'.padEnd(9) }  ${ directory }  (${ removedFiles } ${ removedFiles === 1 ? 'file' : 'files' })` ]),
            ...files.map(({ path, action }) => `  ${ action.padEnd(9) }  ${ path }`),
        ].join('\n'),
    ];

    // One block for each config file that still holds a section of the
    // plugin's.
    for (const file of new Set(remains.config.map((section) => section.file))) {
        blocks.push([
            `Left in ${ file }, where nothing reads it now:`,
            ...remains.config
                .filter((section) => section.file === file)
                .map(({ environment, key }) => `  environments.${ environment }.${ key }`),
        ].join('\n'));
    }

    const { kvNamespaces, d1Databases, r2Buckets, durableObjects } = remains.cloudflare;

    const resources = [
        ...kvNamespaces.map(({ environment, namespaceName, namespaceId }) => {
            return { environment, kind: 'KV namespace', name: namespaceName, id: namespaceId };
        }),
        ...d1Databases.map(({ environment, databaseName, databaseId }) => {
            return { environment, kind: 'D1 database', name: databaseName, id: databaseId };
        }),
    ]
        // An environment that records neither has nothing to show.
        .filter(({ name, id }) => name !== null || id !== null)
        .map(formatResource)
        // Cloudflare gives a bucket no id.
        .concat(r2Buckets.filter(({ bucketName }) => bucketName !== null).map(({ environment, bucketName, shared }) => {
            return `  ${ environment }: R2 bucket ${ bucketName }${ shared ? ' (shared by every environment)' : '' }`;
        }))
        .concat(durableObjects.map(({ className }) => {
            return `  Durable Object class ${ className }, in each environment deployed with the plugin`;
        }));

    if (resources.length > 0) {
        blocks.push([ 'Its Cloudflare resources, which this command never deletes:', ...resources ].join('\n'));
    }

    if (remains.secrets.length > 0) {
        blocks.push([ 'Its secrets, left wherever they are set:', ...remains.secrets.map((name) => `  ${ name }`) ].join('\n'));
    }

    if (remains.nodeDefaults.length > 0) {
        blocks.push([
            'Its default settings on Node.js and Deno were:',
            ...remains.nodeDefaults.map(({ key, value }) => `  ${ key }: ${ JSON.stringify(value) }`),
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

// One resource in one environment, as the Cloudflare config records it.
function formatResource({ environment, kind, name, id }) {
    if (name === null) {
        return `  ${ environment }: ${ kind } with the id ${ id }`;
    }

    return `  ${ environment }: ${ kind } ${ name } (${ id === null ? 'no id recorded' : `id ${ id }` })`;
}
