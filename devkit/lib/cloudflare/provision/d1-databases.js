/**
 * The D1 database step of provisioning: decide, before any write, whether
 * each declared database is verified, adopted, or created; create the ones
 * to create; and list the ids to record in `cloudflare-config.jsonc`. It
 * follows the KV namespace step.
 *
 * Names are never derived: each block records its own, and
 * `readCloudflareEnvironment()` has refused a block without one.
 * @module cloudflare/provision/d1-databases
 */

import UsageError from '../../usage-error.js';


/**
 * @typedef {Object} D1DatabaseDecision
 * @property {string} owner
 * @property {string} config - The block's dotted config path
 * @property {string} bindingName
 * @property {string} databaseName
 * @property {?string} databaseId - Null until a database planned as `created` is created
 * @property {'verified'|'adopted'|'created'} action
 */

/**
 * Decides each database from one listing of the account's databases. A
 * recorded id must name a database with the recorded name. With no id, a
 * database with the name is adopted, else one will be created. A database
 * another environment records is never adopted: each environment has its own.
 * @param {Object} args
 * @param {import('../cloudflare-environment.js').CloudflareD1Database[]} args.d1Databases
 * @param {Array<{ id: string, name: string }>} args.existing - Every database in the account
 * @param {Array<{ databaseId: string, path: string }>} [args.recordedElsewhere] - The ids the other
 *     environments record (`d1DatabaseIdsElsewhere`)
 * @param {string} args.environment - The environment's name, for messages
 * @param {string} args.configFilepath - For messages
 * @returns {D1DatabaseDecision[]} In declaration order
 * @throws {UsageError} When a recorded id is not in the account, or names a database with another name, or
 *     the database to adopt is another environment's
 */
export function decideD1Databases(args) {
    const { d1Databases, existing, recordedElsewhere = [], environment, configFilepath } = args;

    const byId = new Map(existing.map((database) => [ database.id, database ]));
    const byName = new Map(existing.map((database) => [ database.name, database ]));

    return d1Databases.map((database) => {
        const { owner, config, bindingName, databaseName, databaseId } = database;
        const decision = { owner, config, bindingName, databaseName };
        const idPath = `environments.${ environment }.${ config }.databaseId`;
        const fix = 'Replace it with the id of the database named there, or put back the "replace-with-" placeholder, '
            + 'and provisioning finds or creates the database by its name.';

        if (databaseId !== null) {
            const found = byId.get(databaseId);

            if (!found) {
                throw new UsageError(
                    `${ idPath } in ${ configFilepath } is "${ databaseId }", which is not a D1 database in this `
                    + `Cloudflare account. ${ fix }`,
                );
            }

            if (found.name !== databaseName) {
                throw new UsageError(
                    `${ idPath } in ${ configFilepath } is the id of the D1 database "${ found.name }", but `
                    + `${ config }.databaseName is "${ databaseName }". ${ fix }`,
                );
            }

            return { ...decision, databaseId, action: 'verified' };
        }

        const adopted = byName.get(databaseName);

        if (adopted) {
            const elsewhere = recordedElsewhere.find((other) => other.databaseId === adopted.id);

            if (elsewhere) {
                throw new UsageError(
                    `environments.${ environment }.${ config }.databaseName in ${ configFilepath } is `
                    + `"${ databaseName }", the name of the D1 database ${ elsewhere.path } records. Each environment `
                    + 'needs its own D1 database: give this one its own name, and provisioning finds or creates it.',
                );
            }

            return { ...decision, databaseId: adopted.id, action: 'adopted' };
        }

        return { ...decision, databaseId: null, action: 'created' };
    });
}

/**
 * Creates each database planned as `created`, in declaration order.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {D1DatabaseDecision[]} args.decisions
 * @returns {Promise<D1DatabaseDecision[]>} The decisions, each created one with its new id
 */
export async function createD1Databases(args) {
    const { client, decisions } = args;
    const results = [];

    for (const decision of decisions) {
        if (decision.action === 'created') {
            // One at a time, in order: a failure leaves the earlier ones
            // created, and a re-run adopts them by name.
            // eslint-disable-next-line no-await-in-loop
            const created = await client.createD1Database(decision.databaseName);
            results.push({ ...decision, databaseId: created.id });
        } else {
            results.push(decision);
        }
    }

    return results;
}

/**
 * The ids to record: every database that was not already recorded.
 * @param {Object} args
 * @param {D1DatabaseDecision[]} args.decisions
 * @param {string} args.environment
 * @param {string} [args.standInId] - Used in place of every id, to plan the edit before any write
 * @returns {import('./cloudflare-config-edit.js').ConfigChange[]}
 */
export function listD1DatabaseIdChanges(args) {
    const { decisions, environment, standInId } = args;

    return decisions
        .filter(({ action }) => action !== 'verified')
        .map(({ config, databaseId }) => ({
            path: [ 'environments', environment, ...config.split('.'), 'databaseId' ],
            value: standInId ?? databaseId,
            hint: standInId ? 'replace-with-database-id' : undefined,
        }));
}
