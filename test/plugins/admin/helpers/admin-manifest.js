import fs from 'node:fs';


/**
 * Reads the admin plugin's manifest.
 * @returns {Object} A fresh copy of plugins/admin/plugin.json
 */
export function readAdminManifest() {
    return JSON.parse(fs.readFileSync(new URL('../../../../plugins/admin/plugin.json', import.meta.url), 'utf8'));
}
