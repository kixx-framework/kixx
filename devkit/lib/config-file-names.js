/**
 * The names of a project's two config files, one per target.
 * @module config-file-names
 */

/** The app's config on Node.js and Deno. */
export const NODE_CONFIG_FILE_NAME = 'node-config.jsonc';

/** The app's config on Cloudflare. A project without the target has none. */
export const CLOUDFLARE_CONFIG_FILE_NAME = 'cloudflare-config.jsonc';
