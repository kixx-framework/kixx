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
 */
export async function readR2Buckets(args) {
    const { client, r2Buckets } = args;
    const decisions = [];

    for (const bucket of r2Buckets) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await client.getR2Bucket(bucket.bucketName);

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
 */
export async function createR2Buckets(args) {
    const { client, decisions } = args;

    for (const { action, bucketName } of decisions) {
        if (action === 'created') {
            // One at a time, in order: a failure leaves the earlier ones
            // created, and a re-run finds them by name.
            // eslint-disable-next-line no-await-in-loop
            await client.createR2Bucket(bucketName);
        }
    }

    return decisions;
}
