/**
 * `kixx-dev env create`: leaves a project ready for a new environment. It
 * records the environment's git branch and site origin in the project's own
 * `.kixx/config.json`, adds the environment to the app's config files,
 * with the names of the Cloudflare resources the installed plugins declare,
 * creates its `.env.<name>`, and makes sure git ignores the rest of `.kixx/`.
 *
 * It writes files and runs no git command. It reads everything and works
 * out every new file first, so a refusal leaves the project untouched, and
 * it never overwrites a recorded value, so it is safe to run again.
 * @module environments/create-environment
 */

import path from 'node:path';

import defaultFileSystem from '../file-system.js';
import { insertJsoncMember } from '../jsonc/edit-jsonc.js';
import { listPluginResources, planResourceConfig } from '../plugins/resource-config.js';
import UsageError from '../usage-error.js';
import { assertFunction, assertNonEmptyString, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';
import {
    BRANCH_NAME_RULE,
    ENVIRONMENT_NAME_RULE,
    LOCAL_ENVIRONMENT,
    isBranchName,
    isEnvironmentName,
    isLocalEnvironment,
    normalizeOrigin,
} from './environment-name.js';
import { readProjectSettings, writeProjectSettings } from './project-settings.js';
import { planGitignore } from './gitignore.js';
import { DEFAULT_ENVIRONMENT, DEFAULT_ENVIRONMENT_BRANCH, DEPLOY_KEY_VARIABLE } from './resolve-environment.js';


const SETTINGS_PATHNAME = '.kixx/config.json';
const NODE_CONFIG_PATHNAME = 'node-config.jsonc';
const CLOUDFLARE_CONFIG_PATHNAME = 'cloudflare-config.jsonc';
const EXAMPLE_DOTENV_PATHNAME = 'example.env';

// A workers.dev subdomain allows no more.
const MAX_WORKER_NAME_LENGTH = 63;

// The config reader of 7.0.0-alpha.2's core (readConfig()) takes an
// "environments" object that has this key for something other than a plain
// object, and then refuses every environment. Later cores read it, but a
// project keeps its old core until `kixx-dev upgrade` exists, so the name is
// refused here although the name rule allows it. The refusal can go then.
const UNREADABLE_ENVIRONMENT_NAME = 'constructor';

const WORKER_NAME_TOKEN = '<worker>';

/**
 * The block a new environment gets in `cloudflare-config.jsonc`, with
 * `<worker>` where the Worker's name goes. It has the shape of the block a
 * new project's `production` gets, and the same placeholder ids, which
 * `kixx-dev cloudflare provision` replaces with the ids of the namespaces it
 * creates or finds.
 *
 * WARNING: keep its keys equal to the `production` block of
 * `templates/project/cloudflare-config.jsonc`. A conformance test compares
 * the two.
 */
export const CLOUDFLARE_ENVIRONMENT_BLOCK = `{
    "WORKER": { "name": "<worker>" },
    "KEY_VALUE_STORE": {
        "namespaceName": "<worker>-key-value-store",
        "namespaceId": "replace-with-key-value-namespace-id"
    },
    "CONTENT_STORE": {
        "kvNamespace": {
            "namespaceName": "<worker>-content-store",
            "namespaceId": "replace-with-content-namespace-id"
        }
    }
}`;

// Every file this command writes is tracked, and the code fingerprint
// covers each one.
const FINGERPRINT_NOTE = 'Committing these changes gives the project a new code fingerprint. An environment that is '
    + 'already running then refuses content-only publishes from the new commit until its code is deployed again. '
    + 'On Cloudflare, "kixx-dev deploy -e <environment>" does that. On a Node.js or Deno host, that means '
    + 'pre-staging the content under a new build id and restarting the server with it.';


/**
 * @typedef {Object} CreatedEnvironment
 * @property {string} name
 * @property {string} branch - The git branch the environment deploys
 * @property {string|null} origin - The site origin, or null when none is recorded
 * @property {Array<{path: string, action: 'created'|'updated'|'unchanged'}>} files - Each file the command looked after, by its path from the project root
 * @property {string[]} nextSteps - What to do next. Each is an instruction that ends with a colon, then one or more lines that each hold a command, indented four spaces.
 * @property {string[]} warnings - Notes the user should read
 */

/**
 * Sets up an environment in a project's files.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project root
 * @param {string} args.name - The environment's name
 * @param {string} [args.branch] - The git branch it deploys; default `main` for `production`, else the name
 * @param {string} [args.origin] - Its site origin
 * @param {Object} args.tooling - The project's tooling bag. Its `parseJsonc()` reads the config files. Its `readInstallation()` lists the plugins' Cloudflare resources, and is called only when `cloudflare-config.jsonc` gets a new environment.
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<CreatedEnvironment>}
 * @throws {UsageError} When the name, the branch, or the origin is not valid; when a recorded value differs from one given or is not valid; when a config file can't be read or edited safely; or when `.gitignore` ignores all of `.kixx/`. Nothing is written.
 * @throws {Error} What the project's `readInstallation()` throws for a project whose manifests are not valid. Nothing is written.
 */
export async function createEnvironment(args) {
    const {
        projectDirectory,
        name,
        branch: givenBranch,
        origin: givenOrigin,
        tooling,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    const parseJsonc = tooling?.tooling?.parseJsonc;

    assertNonEmptyString(projectDirectory, 'createEnvironment() requires a projectDirectory');
    assertFunction(parseJsonc, 'createEnvironment() requires the project\'s parseJsonc()');

    const given = checkArguments({ name, branch: givenBranch, origin: givenOrigin });
    const project = { projectDirectory, fileSystem, parseJsonc, tooling, name };

    // Check, then write: every plan below is read and worked out, and each
    // may refuse, before the first file changes.
    const settings = await planSettings(project, given);

    const cloudflare = await planCloudflareConfig(project);

    const plans = [
        settings.plan,
        await planNodeConfig(project),
        cloudflare?.plan,
    ];

    const dotenv = await planDotenv(project);

    plans.push(dotenv.plan, await planGitignore(project));

    const files = [];

    for (const plan of plans) {
        if (plan) {
            // One file at a time, in the order they are reported.
            // eslint-disable-next-line no-await-in-loop
            await plan.write?.();

            files.push({ path: plan.path, action: plan.action });
        }
    }

    const changed = files.filter(({ action }) => action !== 'unchanged').map((file) => file.path);
    const { branch, origin } = settings;

    return {
        name,
        branch,
        origin,
        files,
        nextSteps: listNextSteps({ name, branch, origin, changed, cloudflare: cloudflare !== null }),
        warnings: [
            ...(cloudflare?.warnings ?? []),
            ...(dotenv.warning ? [ dotenv.warning ] : []),
            ...(changed.length > 0 ? [ FINGERPRINT_NOTE ] : []),
        ],
    };
}

function checkArguments({ name, branch, origin }) {
    if (!isEnvironmentName(name)) {
        throw new UsageError(
            `"${ name }" is not an environment name. An environment name is ${ ENVIRONMENT_NAME_RULE }.`,
        );
    }

    if (isLocalEnvironment(name)) {
        throw new UsageError(
            `"${ LOCAL_ENVIRONMENT }" is the local environment that "kixx-dev dev" runs. Every project has it, `
            + 'and it has no branch and no site origin, so there is nothing to create. Choose another name, '
            + 'such as "staging".',
        );
    }

    if (name === UNREADABLE_ENVIRONMENT_NAME) {
        throw new UsageError(
            `"${ name }" can't name an environment. The app can't read a config file whose "environments" has `
            + 'that key, so it would no longer start in any environment. Choose another name.',
        );
    }

    if (branch !== undefined && !isBranchName(branch)) {
        throw new UsageError(
            `The --branch value ${ JSON.stringify(branch) } is not a git branch name. A branch name is `
            + `${ BRANCH_NAME_RULE }.`,
        );
    }

    if (origin === undefined) {
        return { branch, origin };
    }

    try {
        return { branch, origin: normalizeOrigin(origin) };
    } catch (cause) {
        if (!(cause instanceof UsageError)) {
            throw cause;
        }

        throw new UsageError(`The --origin value is not valid: ${ cause.message }`, { cause });
    }
}

// The project's own settings file, never the merged view: what is recorded
// here must reach a teammate and a CI checkout.
async function planSettings(project, given) {
    const { projectDirectory, fileSystem, name } = project;
    const { filepath, exists, data } = await readProjectSettings({ projectDirectory, fileSystem });

    const app = readSettingsObject(data, 'app', 'app', filepath);
    const environments = readSettingsObject(app, 'environments', 'app.environments', filepath);
    const recorded = readSettingsObject(environments, name, `app.environments.${ name }`, filepath);

    const recordedBranch = readOwn(recorded, 'branch');
    const recordedOrigin = readOwn(recorded, 'origin');

    // Only what is not recorded yet. A recorded value is never overwritten.
    const additions = {};

    let branch = recordedBranch;
    let origin = null;

    if (isNotRecorded(recordedBranch)) {
        branch = given.branch ?? (name === DEFAULT_ENVIRONMENT ? DEFAULT_ENVIRONMENT_BRANCH : name);
        additions.branch = branch;
    } else if (!isBranchName(recordedBranch)) {
        // A hand edit is the developer's to repair.
        throw new UsageError(
            `The branch recorded for the "${ name }" environment, ${ JSON.stringify(recordedBranch) }, is not a `
            + `git branch name. Edit app.environments.${ name }.branch in ${ filepath }.`,
        );
    } else if (given.branch !== undefined && given.branch !== recordedBranch) {
        throw createDifferingValueError({ name, key: 'branch', flag: '--branch', recorded: recordedBranch, given: given.branch, filepath });
    }

    if (isNotRecorded(recordedOrigin)) {
        if (given.origin !== undefined) {
            origin = given.origin;
            additions.origin = origin;
        }
    } else {
        origin = normalizeRecordedOrigin({ name, recordedOrigin, filepath });

        if (given.origin !== undefined && given.origin !== origin) {
            throw createDifferingValueError({ name, key: 'origin', flag: '--origin', recorded: recordedOrigin, given: given.origin, filepath });
        }
    }

    if (Object.keys(additions).length === 0) {
        return { branch, origin, plan: { path: SETTINGS_PATHNAME, action: 'unchanged' } };
    }

    const nextData = {
        ...data,
        app: {
            ...app,
            environments: {
                ...environments,
                [name]: { ...recorded, ...additions },
            },
        },
    };

    return {
        branch,
        origin,
        plan: {
            path: SETTINGS_PATHNAME,
            action: exists ? 'updated' : 'created',
            async write() {
                await writeProjectSettings({ projectDirectory, data: nextData, fileSystem });
            },
        },
    };
}

function normalizeRecordedOrigin({ name, recordedOrigin, filepath }) {
    try {
        return normalizeOrigin(recordedOrigin);
    } catch (cause) {
        if (!(cause instanceof UsageError)) {
            throw cause;
        }

        throw new UsageError(
            `The site origin recorded for the "${ name }" environment is not valid: ${ cause.message } `
            + `Edit app.environments.${ name }.origin in ${ filepath }.`,
            { cause },
        );
    }
}

function createDifferingValueError({ name, key, flag, recorded, given, filepath }) {
    return new UsageError(
        `The "${ name }" environment already records the ${ key } "${ recorded }", and ${ flag } gave "${ given }". `
        + `A recorded value is never overwritten. To change it, edit app.environments.${ name }.${ key } in ${ filepath }.`,
    );
}

// The app refuses to boot an environment its config doesn't define, so each
// config file gets a block for the new one.
async function planNodeConfig(project) {
    const filepath = path.join(project.projectDirectory, NODE_CONFIG_PATHNAME);
    const text = await readTextFile(project.fileSystem, filepath);

    if (text === null) {
        throw new UsageError(
            `The project has no ${ NODE_CONFIG_PATHNAME } (looked for ${ filepath }). The app's Node.js and Deno `
            + 'server reads its environments from it. Restore the file and try again.',
        );
    }

    return planConfigEdit(project, {
        pathname: NODE_CONFIG_PATHNAME,
        filepath,
        text,
        renderBlock: () => '{}',
    });
}

// Only for a project that deploys to Cloudflare. Each environment is its
// own Worker with its own resources.
async function planCloudflareConfig(project) {
    const { projectDirectory, fileSystem, parseJsonc, tooling, name } = project;
    const filepath = path.join(projectDirectory, CLOUDFLARE_CONFIG_PATHNAME);
    const text = await readTextFile(fileSystem, filepath);

    if (text === null) {
        return null;
    }

    const renderBlock = (config) => {
        const appName = readOwn(config, 'name');

        if (!isNonEmptyString(appName)) {
            throw new UsageError(
                `${ filepath } has no "name", which names the "${ name }" environment's Worker. `
                + 'Add a top-level "name" and try again.',
            );
        }

        const workerName = name === DEFAULT_ENVIRONMENT ? appName : `${ appName }-${ name }`;

        if (workerName.length > MAX_WORKER_NAME_LENGTH) {
            throw new UsageError(
                `The "${ name }" environment's Worker would be named "${ workerName }", which is `
                + `${ workerName.length } characters. A Worker name may have ${ MAX_WORKER_NAME_LENGTH } at most. `
                + `Shorten the environment's name, or the "name" in ${ filepath }.`,
            );
        }

        // The name goes inside JSON strings.
        const escaped = JSON.stringify(workerName).slice(1, -1);

        return CLOUDFLARE_ENVIRONMENT_BLOCK.replaceAll(WORKER_NAME_TOKEN, () => escaped);
    };

    const plan = planConfigEdit(project, { pathname: CLOUDFLARE_CONFIG_PATHNAME, filepath, text, renderBlock });

    // An environment the file already has is left as it is, so nothing more
    // is read for it.
    if (plan.action === 'unchanged') {
        return { plan, warnings: [] };
    }

    // The block above holds core's resources. An installed plugin's KV
    // namespaces and D1 databases need a name in the new environment too,
    // and only the manifests say which there are.
    const installation = await tooling.tooling.readInstallation({
        fileSystem: tooling.createProjectFileSystem(projectDirectory),
    });

    const named = planResourceConfig({
        text: plan.text,
        filepath,
        parseJsonc,
        resources: listPluginResources(installation),
        environments: [ name ],
    });

    return {
        plan: {
            path: plan.path,
            action: plan.action,
            // Core's block and the plugins' names, in one write.
            async write() {
                await fileSystem.writeFile(filepath, named.text);
            },
        },
        warnings: named.warnings,
    };
}

// Adds `environments.<name>` to a JSONC config file, unless it is there.
// The project's own parser says what the file holds before and after: the
// edit is kept only when it added exactly the one member.
function planConfigEdit(project, file) {
    const { fileSystem, parseJsonc, name } = project;
    const { pathname, filepath, text, renderBlock } = file;

    let before;

    try {
        before = parseJsonc(text);
    } catch (cause) {
        throw new UsageError(`Unable to parse JSONC in ${ filepath }: ${ cause.message }`, { cause });
    }

    if (isRecord(readOwn(before, 'environments')) && Object.hasOwn(before.environments, name)) {
        return { path: pathname, action: 'unchanged' };
    }

    const valueText = renderBlock(before);

    const refuse = (problem, cause) => {
        return new UsageError(
            `Unable to add the "${ name }" environment to ${ filepath }: ${ problem }. Nothing was written. `
            + 'Add this to the file\'s "environments" object yourself, then run the command again:\n\n'
            + `${ indentLines(`${ JSON.stringify(name) }: ${ valueText }`) }\n`,
            { cause },
        );
    };

    let edited;

    try {
        edited = insertJsoncMember(text, { path: [ 'environments' ], key: name, valueText });
    } catch (cause) {
        // Anything without a reason is a defect, not a file it can't edit.
        if (!cause.reason) {
            throw cause;
        }

        throw refuse(lowerFirst(cause.message), cause);
    }

    let after;
    let expected;

    try {
        after = parseJsonc(edited);
        expected = { ...before, environments: { ...before.environments, [name]: parseJsonc(valueText) } };
    } catch (cause) {
        throw refuse('the edited text does not parse', cause);
    }

    // Both hold their keys in the file's order, so the texts are equal
    // exactly when the values are.
    if (JSON.stringify(after) !== JSON.stringify(expected)) {
        throw refuse('the edit would change more than that one block');
    }

    return {
        path: pathname,
        action: 'updated',
        text: edited,
        async write() {
            await fileSystem.writeFile(filepath, edited);
        },
    };
}

async function planDotenv(project) {
    const { projectDirectory, fileSystem, name } = project;
    const pathname = `.env.${ name }`;
    const filepath = path.join(projectDirectory, pathname);

    if (await fileSystem.isFile(filepath)) {
        return { plan: { path: pathname, action: 'unchanged' } };
    }

    const examplePath = path.join(projectDirectory, EXAMPLE_DOTENV_PATHNAME);

    if (!await fileSystem.isFile(examplePath)) {
        return {
            plan: null,
            warning: `The project has no ${ EXAMPLE_DOTENV_PATHNAME } to copy, so no ${ pathname } was created. `
                + `Create ${ pathname } yourself before you run the environment.`,
        };
    }

    // A byte copy: the file is the developer's to fill in.
    const bytes = new Uint8Array(await fileSystem.readBinaryFile(examplePath));

    return {
        plan: {
            path: pathname,
            action: 'created',
            async write() {
                await fileSystem.writeBinaryFile(filepath, bytes);
            },
        },
    };
}

// .kixx/ holds secrets and local data beside the one tracked file, so git
// must ignore everything in it but config.json.
// Commands to copy. This module runs none of them.
function listNextSteps({ name, branch, origin, changed, cloudflare }) {
    const steps = [];

    if (changed.length > 0) {
        steps.push(formatStep('Commit the changes', [
            `git add ${ changed.join(' ') }`,
            `git commit -m "Set up the ${ name } environment"`,
        ]));
    }

    if (branch !== DEFAULT_ENVIRONMENT_BRANCH) {
        steps.push(formatStep(`Create the "${ branch }" branch, unless it exists, and push it`, [
            `git branch ${ branch }`,
            `git push -u origin ${ branch }`,
        ]));
    }

    // On Cloudflare, provisioning makes the key when there is none and sets
    // its hash, so the hash step is only a Node.js or Deno host's.
    const deployKeyStep = cloudflare
        ? `Keep the environment's deploy key in the ${ DEPLOY_KEY_VARIABLE } environment variable, or at `
            + `app.environments.${ name }.deployKey in .kixx/secrets.json. On Cloudflare, provisioning makes one `
            + 'there when you have none, and sets its hash as the Worker\'s DEPLOY_KEY_HASH secret. On a Node.js or '
            + 'Deno host, make one and set the hash as DEPLOY_KEY_HASH in the server\'s secrets'
        : `Make a deploy key and its hash. Keep the key in the ${ DEPLOY_KEY_VARIABLE } environment variable, or at `
            + `app.environments.${ name }.deployKey in .kixx/secrets.json, and set the hash as DEPLOY_KEY_HASH in the `
            + 'server\'s secrets';

    steps.push(formatStep(deployKeyStep, [ 'kixx-dev deploy-key generate' ]));

    if (origin === null) {
        steps.push(formatStep('Record the site origin, once the environment has one', [
            `kixx-dev env create ${ name } --origin <url>`,
        ]));
    }

    if (cloudflare) {
        steps.push(formatStep('Create the environment on Cloudflare', [
            `kixx-dev cloudflare provision -e ${ name }`,
        ]));
    }

    return steps;
}

function formatStep(instruction, commands) {
    return `${ instruction }:\n${ indentLines(commands.join('\n')) }`;
}

function indentLines(text) {
    return text.split('\n').map((line) => `    ${ line }`).join('\n');
}

function lowerFirst(text) {
    return text.charAt(0).toLowerCase() + text.slice(1);
}

async function readTextFile(fileSystem, filepath) {
    try {
        return await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return null;
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }
}

// A null in the project's file cancels a value from the home layer, so it
// counts as not recorded.
function isNotRecorded(value) {
    return value === undefined || value === null;
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name an environment.
function isRecord(value) {
    return isObjectNotNull(value) && !Array.isArray(value);
}

function readOwn(value, key) {
    return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// Reads an object of the settings file that this command adds to. One that
// is missing reads as empty; anything but an object is the developer's to
// repair, because writing over it would lose what it holds.
function readSettingsObject(parent, key, keyPath, filepath) {
    const value = readOwn(parent, key);

    if (isNotRecorded(value)) {
        return {};
    }

    if (!isRecord(value)) {
        throw new UsageError(
            `Expected ${ keyPath } to be a JSON object in ${ filepath }, and found ${ JSON.stringify(value) }. `
            + 'Edit the file and try again.',
        );
    }

    return value;
}
