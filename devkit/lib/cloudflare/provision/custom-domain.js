/**
 * The custom domain step of provisioning: the site origin's host, when it
 * isn't under workers.dev, is the Worker's one custom domain (OP5).
 *
 * Every check runs before any write (PC12): the host's zone must be an
 * active zone of this account, the host must not be another Worker's custom
 * domain, and a host not yet attached must have no DNS record of any type,
 * so attaching can never take over a live site (OP14).
 * @module cloudflare/provision/custom-domain
 */

import UsageError from '../../usage-error.js';


/**
 * Phase B: the zone, the custom domains for the host, and, when the host is
 * not attached, its DNS records.
 * @param {Object} args
 * @param {Object} args.client
 * @param {string} args.hostname
 * @returns {Promise<{ hostname: string, zone: ?Object, zonesTried: string[], domains: Object[], dnsRecords: Object[] }>}
 */
export async function readCustomDomain(args) {
    const { client, hostname } = args;
    const zonesTried = listZoneCandidates(hostname);

    let zone = null;

    // The most specific name first: a subdomain may be a zone of its own.
    for (const candidate of zonesTried) {
        // eslint-disable-next-line no-await-in-loop
        const zones = await client.findZones(candidate);

        if (zones.length > 0) {
            zone = zones[0];
            break;
        }
    }

    if (zone === null) {
        return { hostname, zone, zonesTried, domains: [], dnsRecords: [] };
    }

    const domains = await client.listWorkerDomains({ hostname });
    const attached = domains.some((domain) => domain.hostname === hostname);
    const dnsRecords = attached ? [] : await client.listDnsRecords(zone.id, hostname);

    return { hostname, zone, zonesTried, domains, dnsRecords };
}

/**
 * Phase C: attach or verify, or refuse.
 * @param {Object} args
 * @param {Object} args.facts - From {@link readCustomDomain}
 * @param {string} args.workerName
 * @param {string} args.environment
 * @returns {{ hostname: string, zoneId: string, zoneName: string, action: 'attached'|'verified' }}
 * @throws {UsageError} When the zone is missing or not active, the host is another Worker's, or it has a DNS record
 */
export function planCustomDomain(args) {
    const { facts, workerName, environment } = args;
    const { hostname, zone, zonesTried, domains, dnsRecords } = facts;
    const fixOrigin = `Or change app.environments.${ environment }.origin in .kixx/config.json. Nothing was written.`;

    if (zone === null) {
        throw new UsageError(
            `The site origin's host, ${ hostname }, is in no zone of this Cloudflare account (looked for `
            + `${ zonesTried.join(', ') || 'no zone name: a host needs at least two labels' }). Add the domain to `
            + `the account in the Cloudflare dashboard, then run this again. ${ fixOrigin }`,
        );
    }

    if (zone.status !== 'active') {
        throw new UsageError(
            `The zone ${ zone.name }, which holds the site origin's host ${ hostname }, is "${ zone.status }", not `
            + 'active. Finish setting it up in the Cloudflare dashboard (its name servers must point to '
            + `Cloudflare), then run this again. ${ fixOrigin }`,
        );
    }

    const domain = domains.find((candidate) => candidate.hostname === hostname);

    if (domain && domain.service === workerName) {
        return { hostname, zoneId: zone.id, zoneName: zone.name, action: 'verified' };
    }

    if (domain) {
        throw new UsageError(
            `${ hostname } is already the custom domain of the Worker "${ domain.service }". Remove it from that `
            + `Worker in the Cloudflare dashboard, then run this again. ${ fixOrigin }`,
        );
    }

    if (dnsRecords.length > 0) {
        const types = [ ...new Set(dnsRecords.map((record) => record.type)) ].sort().join(', ');

        throw new UsageError(
            `${ hostname } has DNS records in the zone ${ zone.name } (${ types }), so attaching it to the Worker `
            + 'could take over a site that is live there. Remove the records in the Cloudflare dashboard (DNS), '
            + `then run this again: Cloudflare creates the record the Worker needs. ${ fixOrigin }`,
        );
    }

    return { hostname, zoneId: zone.id, zoneName: zone.name, action: 'attached' };
}

/**
 * Phase E: attach the host to the Worker, unless it is already.
 * @param {Object} args
 * @param {Object} args.client
 * @param {string} args.workerName
 * @param {?Object} args.plan - From {@link planCustomDomain}
 * @returns {Promise<?{ hostname: string, zoneName: string, action: string }>} The result, or null with no custom domain
 */
export async function attachCustomDomain(args) {
    const { client, workerName, plan } = args;

    if (!plan) {
        return null;
    }

    if (plan.action === 'attached') {
        await client.attachWorkerDomain({ hostname: plan.hostname, service: workerName, zoneId: plan.zoneId });
    }

    return { hostname: plan.hostname, zoneName: plan.zoneName, action: plan.action };
}

// The host, then each parent name down to two labels.
function listZoneCandidates(hostname) {
    const labels = hostname.split('.');
    const candidates = [];

    for (let index = 0; labels.length - index >= 2; index += 1) {
        candidates.push(labels.slice(index).join('.'));
    }

    return candidates;
}
