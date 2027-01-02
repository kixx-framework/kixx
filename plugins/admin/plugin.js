import { isDevelopmentEnvironment } from '../../kixx/config/environment.js';
import { OperationalError } from '../../kixx/errors/mod.js';
import CsrfTokenSigner from '../../kixx/forms/csrf-token-signer.js';
import { assertValidAdminConfig } from './lib/admin-config.js';
import AdminInviteCollection from './lib/collections/admin-invite-collection.js';
import AdminUserCollection from './lib/collections/admin-user-collection.js';
import RateLimitCollection from './lib/collections/rate-limit-collection.js';
import UserSessionCollection from './lib/collections/user-session-collection.js';
import { buildAdminNavigation } from './lib/navigation.js';
import { buildAdminRoles } from './lib/permissions/roles.js';


const CSRF_SECRET = 'CSRF_TOKEN_SIGNING_SECRET';

// Public, so it protects nothing. It lets a new project boot with no setup,
// and is never used outside development.
const DEVELOPMENT_CSRF_SECRET = 'insecure-csrf-token-signing-secret-for-development-only';


/**
 * Checks the plugin's config and registers the CSRF token signer.
 * @param {import('../../kixx/context/application-context.js').default} context
 * @throws {AssertionError} When an ADMIN setting is invalid; the message names its path
 * @throws {OperationalError} When CSRF_TOKEN_SIGNING_SECRET is not set outside development, or is the development value
 */
export function register(context) {
    assertValidAdminConfig(context.config.env);

    context.registerService('CsrfTokenSigner', new CsrfTokenSigner(readCsrfSecret(context)));
}

/**
 * Builds the role registry and the panel's navigation from the grants and the
 * navigation items every installed manifest declares, and registers the
 * plugin's collections: users and invites in the document
 * store, sessions and rate limits in the key/value store.
 * @param {import('../../kixx/context/application-context.js').default} context
 * @throws {AssertionError} When a manifest's grant names an unknown role; the message names the manifest's owner
 * @throws {AssertionError} When a manifest's navigation item names an unknown group; the message names the manifest's owner
 */
export function initialize(context) {
    context.registerService('AdminRoles', buildAdminRoles(context.permissions));
    context.registerService('AdminNavigation', buildAdminNavigation(context.adminPanel.navigation));

    const documentStore = context.getService('DocumentStore');
    const keyValueStore = context.getService('KeyValueStore');

    documentStore.defineIndexes(AdminUserCollection.INDEXES);

    context.registerCollection('AdminUser', new AdminUserCollection({ db: documentStore }));
    context.registerCollection('AdminInvite', new AdminInviteCollection({ db: documentStore }));
    context.registerCollection('UserSession', new UserSessionCollection({ db: keyValueStore }));
    context.registerCollection('RateLimit', new RateLimitCollection({ db: keyValueStore }));
}

function readCsrfSecret(context) {
    const secret = context.getEnvString(CSRF_SECRET);

    if (isDevelopmentEnvironment(context.config)) {
        if (secret) {
            return secret;
        }
    } else {
        // The development value is public, so setting it is no better than
        // setting nothing.
        if (!secret || secret === DEVELOPMENT_CSRF_SECRET) {
            throw new OperationalError(
                `${ CSRF_SECRET } must be set to a secret value of its own outside development.`,
                {},
                readCsrfSecret,
            );
        }

        return secret;
    }

    context.logger.warn(`${ CSRF_SECRET } is not set; signing admin forms with a fixed, development-only value`);

    return DEVELOPMENT_CSRF_SECRET;
}
