/**
 * The rules for what names an environment: its name, its git branch, and
 * its site origin. Core validates none of them, and each ends up somewhere
 * a bad value does harm: a file name, a JSON key, a git argument, a tracked
 * file.
 * @module environments/environment-name
 */

import UsageError from '../usage-error.js';
import { isString } from '../vendor/kixx-assert/mod.js';


/**
 * The built-in local environment, which `kixx-dev dev` runs. It has no
 * branch, no site origin, and no deploy key, and takes no publish.
 */
export const LOCAL_ENVIRONMENT = 'development';

/** What an environment name must match, in words, for a message. */
export const ENVIRONMENT_NAME_RULE = '1 to 32 lowercase letters, digits, and hyphens, starting with a letter '
    + 'and not ending with a hyphen';

/** What a git branch name must be, in words, for a message. */
export const BRANCH_NAME_RULE = 'letters, digits, ".", "_", "-", and "/", as git allows them in a branch name: '
    + 'no "-", "/", or "." first, no "/" or "." last, no "..", no "//", and no part of the path that starts with '
    + '"." or ends with ".lock"';

/** What a site origin must be, in words, for a message. */
export const ORIGIN_RULE = 'an absolute http: or https: URL with no user name, password, path, query, or fragment, '
    + 'such as https://www.example.com';

// The name becomes a file name (.env.<name>), a JSON key, the default
// branch name, and part of a Cloudflare Worker name.
const ENVIRONMENT_NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/;
const MAX_BRANCH_NAME_LENGTH = 255;


/**
 * @param {*} value
 * @returns {boolean} Whether the value may name an environment
 */
export function isEnvironmentName(value) {
    return isString(value) && ENVIRONMENT_NAME_PATTERN.test(value);
}

/**
 * @param {*} name
 * @returns {boolean} Whether the name is the built-in local environment
 */
export function isLocalEnvironment(name) {
    return name === LOCAL_ENVIRONMENT;
}

/**
 * Checks a git branch name without running git: a subset of git's own rules
 * for a ref, which also keeps out anything git would read as an option.
 * @param {*} value
 * @returns {boolean}
 */
export function isBranchName(value) {
    return isString(value)
        && value.length <= MAX_BRANCH_NAME_LENGTH
        && BRANCH_NAME_PATTERN.test(value)
        && !/^[-/.]/.test(value)
        && !/(?:[/.]|\.lock)$/.test(value)
        && !value.includes('..')
        && !value.includes('//')
        // git refuses both in any part of the path, not only the last.
        && value.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'));
}

/**
 * Returns a site origin in the form it is stored in: scheme, host, and a
 * port that is not the scheme's default. It goes into a tracked file, so
 * one that holds a credential is refused.
 * @param {*} value
 * @returns {string}
 * @throws {UsageError} When the value is not a site origin. The message never holds a credential.
 */
export function normalizeOrigin(value) {
    const problem = findOriginProblem(value);

    if (problem) {
        throw new UsageError(`${ problem }. A site origin is ${ ORIGIN_RULE }.`);
    }

    return new URL(value).origin;
}

function findOriginProblem(value) {
    if (!isString(value) || value === '') {
        return `${ JSON.stringify(value) ?? String(value) } is not a URL`;
    }

    let url;

    try {
        url = new URL(value);
    } catch {
        return `"${ value }" is not a URL`;
    }

    if (url.username || url.password) {
        return `"${ hideCredentials(url) }" holds a user name or a password`;
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return `"${ value }" is not an http: or https: URL`;
    }

    // Anything after the host shows here, a bare "?" or "#" included.
    if (url.href !== `${ url.origin }/`) {
        return `"${ value }" has a path, a query, or a fragment`;
    }

    return null;
}

// Nothing of a credential belongs in a message, the user name included:
// in an http(s) URL it is often a token.
function hideCredentials(url) {
    const copy = new URL(url.href);

    copy.username = '***';
    copy.password = '';

    return copy.href;
}
