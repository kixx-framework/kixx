/**
 * The object-store plugin's public functions. App code imports them from
 * `plugins/object-store/mod.js`, and another plugin from
 * `../object-store/mod.js`; never from a file inside the plugin, which may
 * move.
 *
 * The store itself comes from `context.getService('ObjectStore')`.
 */

export { getMediaLimits } from './lib/media/media-config.js';
export { default as uploadMedia } from './lib/media/upload-media.js';
