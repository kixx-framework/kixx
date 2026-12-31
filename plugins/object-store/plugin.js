import { assertValidMediaConfig } from './lib/media/media-config.js';


/**
 * Fails the boot when the media config can't work, before any upload does.
 * The platform's adapter registers the ObjectStore service.
 * @param {import('../../kixx/context/application-context.js').default} context
 * @throws {AssertionError} When MEDIA is invalid, or OBJECT_STORE.buckets has no media bucket
 */
export function initialize(context) {
    assertValidMediaConfig(context.config.env);
}
