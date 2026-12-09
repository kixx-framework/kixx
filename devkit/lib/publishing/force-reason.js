/**
 * The `--force` and `--reason` options, shared by the commands that can
 * override the check that a commit contains the commit the site is serving.
 * @module publishing/force-reason
 */

import UsageError from '../usage-error.js';
import { isString } from '../vendor/kixx-assert/mod.js';


/**
 * The server's limit on the reason recorded with an override.
 * @type {number}
 */
export const MAX_REASON_LENGTH = 2000;

/**
 * Resolves the reason to record with an override, or null without `--force`.
 * @param {Object} [options] - The command's parsed options
 * @param {string} [action='publish'] - What the command does, for the message: `publish` or `deploy`
 * @returns {string|null} The reason, trimmed
 * @throws {UsageError} When one option is given without the other, or the reason is too long
 */
export function readForceReason(options, action = 'publish') {
    const force = options?.force === true;
    const reason = options?.reason;

    if (!force) {
        if (reason !== undefined) {
            throw new UsageError(
                `The --reason option goes with --force: it says why a ${ action } overrides the check that the commit `
                + 'contains the commit the site is serving. Add --force, or leave --reason out.',
            );
        }

        return null;
    }

    if (!isString(reason) || reason.trim() === '') {
        throw new UsageError(
            'The --force option needs --reason "<why>": the reason is recorded with the publish.',
        );
    }

    if (reason.trim().length > MAX_REASON_LENGTH) {
        throw new UsageError(
            `The --reason value is ${ reason.trim().length } characters long. The server records at most `
            + `${ MAX_REASON_LENGTH }. Shorten it.`,
        );
    }

    return reason.trim();
}
