/**
 * Turns an environment's name into what a command needs to reach it: its
 * git branch, its site origin, and its deploy key. The branch and the origin
 * come from `app.environments.<name>` in the merged `.kixx/config.json`
 * layers the runner loads; the deploy key from the process environment or
 * the merged `.kixx/secrets.json`.
 *
 * `listEnvironments()` shows the same settings as they are recorded, for
 * `kixx-dev env list`.
 * @module environments/resolve-environment
 */

import UsageError from '../usage-error.js';
import { isNonEmptyString, isString } from '../vendor/kixx-assert/mod.js';
import {
    ENVIRONMENT_NAME_RULE,
    LOCAL_ENVIRONMENT,
    isBranchName,
    isEnvironmentName,
    isLocalEnvironment,
    normalizeOrigin,
} from './environment-name.js';


/** The environment every project has, and the branch it deploys (GIT-2). */
export const DEFAULT_ENVIRONMENT = 'production';
export const DEFAULT_ENVIRONMENT_BRANCH = 'main';

/** The process environment variable that holds the deploy key. */
export const DEPLOY_KEY_VARIABLE = 'KIXX_DEPLOY_KEY';

// A recorded value may be in either settings layer.
const CONFIG_FILE = '.kixx/config.json, in your project or your home directory';


/**
 * @typedef {Object} ResolvedEnvironment
 * @property {string} name
 * @property {string} branch - The git branch the environment deploys
 * @property {string|null} origin - The site origin, normalized, or null when none is recorded
 */

/**
 * Resolves the environment a command was asked to work on.
 * @param {Object} args
 * @param {string} [args.environment] - The value of `--environment`
 * @param {Object} args.config - The merged `.kixx/config.json` layers
 * @returns {ResolvedEnvironment}
 * @throws {UsageError} When no environment is named, the name is not valid or is the local environment, no branch is recorded for it, or a recorded branch or origin is not valid
 */
export function resolveEnvironment(args) {
    const { environment: name, config } = args ?? {};

    if (!isNonEmptyString(name)) {
        throw new UsageError('Name the environment with --environment, such as "-e production".');
    }

    if (!isEnvironmentName(name)) {
        throw new UsageError(
            `"${ name }" is not an environment name. An environment name is ${ ENVIRONMENT_NAME_RULE }.`,
        );
    }

    if (isLocalEnvironment(name)) {
        throw new UsageError(
            `"${ LOCAL_ENVIRONMENT }" is the local environment that "kixx-dev dev" runs. It has no site to `
            + 'publish to. Name a deployed environment, such as "-e production".',
        );
    }

    return {
        name,
        branch: resolveBranch(name, readRecorded(config, name, 'branch')),
        origin: resolveOrigin(name, readRecorded(config, name, 'origin')),
    };
}

/**
 * Returns the environment's site origin, for a command that needs one.
 * @param {ResolvedEnvironment} resolved
 * @returns {string}
 * @throws {UsageError} When no origin is recorded
 */
export function requireOrigin(resolved) {
    const { name, origin } = resolved ?? {};

    if (!isNonEmptyString(origin)) {
        throw new UsageError(
            `No site origin is recorded for the "${ name }" environment. Record it with `
            + `"kixx-dev env create ${ name } --origin <url>".`,
        );
    }

    return origin;
}

/**
 * Looks for the environment's deploy key, without throwing when there is
 * none. The `KIXX_DEPLOY_KEY` environment variable wins, so a CI secret
 * needs no file.
 * @param {Object} args
 * @param {string} args.environment - The environment's name
 * @param {Object} args.secrets - The merged `.kixx/secrets.json` layers
 * @param {Object<string, string>} args.env - The process environment
 * @returns {?{deployKey: string, source: 'environment-variable'|'secrets-file'}} Null when there is none. Never print `deployKey`. `source` is safe to print.
 */
export function findDeployKey(args) {
    const { environment: name, secrets, env } = args ?? {};

    const fromEnvironment = env?.[DEPLOY_KEY_VARIABLE];

    if (isString(fromEnvironment) && fromEnvironment.trim() !== '') {
        return { deployKey: fromEnvironment.trim(), source: 'environment-variable' };
    }

    const fromFile = readRecorded(secrets, name, 'deployKey');

    if (isString(fromFile) && fromFile.trim() !== '') {
        return { deployKey: fromFile.trim(), source: 'secrets-file' };
    }

    return null;
}

/**
 * Finds the environment's deploy key, as {@link findDeployKey} does, and
 * refuses when there is none.
 * @param {Object} args
 * @param {string} args.environment - The environment's name
 * @param {Object} args.secrets - The merged `.kixx/secrets.json` layers
 * @param {Object<string, string>} args.env - The process environment
 * @returns {{deployKey: string, source: 'environment-variable'|'secrets-file'}} Never print `deployKey`. `source` is safe to print.
 * @throws {UsageError} When there is no deploy key
 */
export function resolveDeployKey(args) {
    const found = findDeployKey(args);

    if (found) {
        return found;
    }

    const name = args?.environment;

    throw new UsageError(
        `No deploy key for the "${ name }" environment. Set the ${ DEPLOY_KEY_VARIABLE } environment variable, `
        + `or app.environments.${ name }.deployKey in .kixx/secrets.json. `
        + '"kixx-dev deploy-key generate" makes a key and its hash.',
    );
}

/**
 * Says where a deploy key was read from, for a message. The runner merges
 * the home secrets file under the project's, so the text names both.
 * @param {'environment-variable'|'secrets-file'} source
 * @param {string} environment - The environment's name
 * @returns {string}
 */
export function describeDeployKeySource(source, environment) {
    if (source === 'environment-variable') {
        return `the ${ DEPLOY_KEY_VARIABLE } environment variable`;
    }

    return `app.environments.${ environment }.deployKey in .kixx/secrets.json `
        + '(your project\'s, or the one in your home directory)';
}

/**
 * @typedef {Object} ListedEnvironment
 * @property {string} name
 * @property {string|null} branch - As recorded; `main` for `production` with none recorded; else null
 * @property {string|null} origin - As recorded, or null
 */

/**
 * Lists `production` and every other environment the settings record,
 * `production` first and the rest by name. The local environment is left
 * out. Values are shown as recorded: none is checked, so this never throws
 * for one.
 * @param {Object} args
 * @param {Object} args.config - The merged `.kixx/config.json` layers
 * @returns {{environments: ListedEnvironment[]}}
 */
export function listEnvironments(args) {
    const { config } = args ?? {};
    const recorded = readEnvironments(config);

    const names = Object.keys(recorded)
        .filter((name) => name !== DEFAULT_ENVIRONMENT && !isLocalEnvironment(name))
        .sort();

    const environments = [ DEFAULT_ENVIRONMENT, ...names ].map((name) => {
        const branch = toRecordedText(readRecorded(config, name, 'branch'));

        return {
            name,
            branch: branch ?? (name === DEFAULT_ENVIRONMENT ? DEFAULT_ENVIRONMENT_BRANCH : null),
            origin: toRecordedText(readRecorded(config, name, 'origin')),
        };
    });

    return { environments };
}

function resolveBranch(name, recorded) {
    if (isNotRecorded(recorded)) {
        if (name === DEFAULT_ENVIRONMENT) {
            return DEFAULT_ENVIRONMENT_BRANCH;
        }

        throw new UsageError(
            `The "${ name }" environment is not set up: no branch is recorded for it. `
            + `Run "kixx-dev env create ${ name }".`,
        );
    }

    if (!isBranchName(recorded)) {
        throw new UsageError(
            `The branch recorded for the "${ name }" environment, ${ JSON.stringify(recorded) }, is not a `
            + `git branch name. Edit app.environments.${ name }.branch in ${ CONFIG_FILE }.`,
        );
    }

    return recorded;
}

function resolveOrigin(name, recorded) {
    if (isNotRecorded(recorded)) {
        return null;
    }

    try {
        return normalizeOrigin(recorded);
    } catch (cause) {
        if (!(cause instanceof UsageError)) {
            throw cause;
        }

        throw new UsageError(
            `The site origin recorded for the "${ name }" environment is not valid: ${ cause.message } `
            + `Edit app.environments.${ name }.origin in ${ CONFIG_FILE }.`,
            { cause },
        );
    }
}

// A null in the project layer cancels a value from the home layer.
function isNotRecorded(value) {
    return value === undefined || value === null;
}

// Settings are read with Object.hasOwn(), so an inherited member such as
// "constructor" is never an environment, and an environment may be named so.
function readOwn(value, key) {
    const isRecord = value !== null && typeof value === 'object' && !Array.isArray(value);

    return isRecord && Object.hasOwn(value, key) ? value[key] : undefined;
}

function readEnvironments(settings) {
    const environments = readOwn(readOwn(settings, 'app'), 'environments');

    return environments !== null && typeof environments === 'object' && !Array.isArray(environments) ? environments : {};
}

function readRecorded(settings, name, key) {
    return readOwn(readOwn(readEnvironments(settings), name), key);
}

// A value a person recorded as something other than text is still shown.
function toRecordedText(value) {
    if (isNotRecorded(value)) {
        return null;
    }

    return isString(value) ? value : JSON.stringify(value);
}
