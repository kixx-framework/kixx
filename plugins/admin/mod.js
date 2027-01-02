/**
 * The admin plugin's public functions, for a page or an endpoint another
 * plugin or the app puts behind an admin sign-in. Plugins import them from
 * `../admin/mod.js`, and app code from `plugins/admin/mod.js`; never from a
 * file inside the plugin, which may move.
 */

export { default as authorize } from './lib/middleware/authorize.js';
export { evaluatePermissions, requirePermission } from './lib/permissions/permission-validation.js';
