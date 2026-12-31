/**
 * The R2 bucket step of provisioning: ask, before any write, whether each
 * declared bucket exists, then create the ones that don't.
 *
 * A bucket is addressed by its name, so there is no id to record and nothing
 * is written to `cloudflare-config.jsonc`. A bucket that exists is used as it
 * is, whichever environment made it: that is how environments share one.
 *
 * Names are never derived: each block records its own, and
 * `readCloudflareEnvironment()` has refused a block without one.
 * @module cloudflare/provision/r2-buckets
 */

import UsageError from '../../usage-error.js';


// "NotEntitled", sent with a 403 when the account has no R2 subscription
// (developers.cloudflare.com/r2/api/error-codes/, read 2026-12-30).
const NOT_ENTITLED = 10042;

/**
 * @typedef {Object} R2BucketDecision
 * @property {string} owner
 * @property {string} config - The bucket's own dotted config path
 * @property {string} bucket - Its name in the map of buckets
 * @property {string} bindingName
 * @property {string} bucketName
 * @property {boolean} shared
 * @property {'verified'|'created'} action
 */

/**
 * Asks Cloudflare for each bucket by name. With no bucket it sends nothing,
 * so a project without one needs no R2 permission on its token.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {import('../cloudflare-environment.js').CloudflareR2Bucket[]} args.r2Buckets
 * @returns {Promise<R2BucketDecision[]>} In declaration order; `created` for a bucket still to be created
 * @throws {UsageError} When R2 is not enabled for the account
 */
export async function readR2Buckets(args) {
    const { client, r2Buckets } = args;
    const decisions = [];

    for (const bucket of r2Buckets) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await requestR2(() => client.getR2Bucket(bucket.bucketName));

        decisions.push({ ...bucket, action: existing ? 'verified' : 'created' });
    }

    return decisions;
}

/**
 * Creates each bucket planned as `created`, in declaration order.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {R2BucketDecision[]} args.decisions
 * @returns {Promise<R2BucketDecision[]>} The decisions
 * @throws {UsageError} When R2 is not enabled for the account
 */
export async function createR2Buckets(args) {
    const { client, decisions } = args;

    for (const { action, bucketName } of decisions) {
        if (action === 'created') {
            // One at a time, in order: a failure leaves the earlier ones
            // created, and a re-run finds them by name.
            // eslint-disable-next-line no-await-in-loop
            await requestR2(() => client.createR2Bucket(bucketName));
        }
    }

    return decisions;
}

// A 403 usually means the token lacks a permission. This one doesn't.
async function requestR2(send) {
    try {
        return await send();
    } catch (error) {
        if (error?.name !== 'CloudflareApiError' || !error.hasErrorCode(NOT_ENTITLED)) {
            throw error;
        }

        const { message } = error.errors.find(({ code }) => Number(code) === NOT_ENTITLED);

        throw new UsageError(
            'R2 is not enabled for this Cloudflare account, and the project declares an R2 bucket. '
            + `Enable R2 in the Cloudflare dashboard, then run the command again. Cloudflare said: "${ message }"`,
            { cause: error },
        );
    }
}
