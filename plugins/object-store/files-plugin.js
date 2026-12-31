import { assert, isNonEmptyString, isPlainObject } from '../../kixx/assertions/mod.js';
import FileCollection from './lib/files/file-collection.js';
import FileContentCollection from './lib/files/file-content-collection.js';


/**
 * Registers the File and FileContent collections. The manifest loads this
 * module only when the doc-store plugin is installed.
 *
 * It waits for initialize(), because doc-store is not a dependency: its
 * register() may run after this plugin's.
 * @param {import('../../kixx/context/application-context.js').default} context
 * @throws {AssertionError} When the FILES config is invalid. The message names the config path.
 */
export function initialize(context) {
    const { FILES: files, OBJECT_STORE: objectStore } = context.config.env;

    assert(isPlainObject(files), 'FILES must be an object');

    const { bucket, maxUploadBytes } = files;

    assert(
        Number.isSafeInteger(maxUploadBytes) && maxUploadBytes > 0,
        'FILES.maxUploadBytes must be a positive integer, a number of bytes',
    );

    assert(
        isNonEmptyString(bucket) && isPlainObject(objectStore?.buckets) && Object.hasOwn(objectStore.buckets, bucket),
        'FILES.bucket must name a bucket in OBJECT_STORE.buckets',
    );

    context.registerCollection('File', new FileCollection({ db: context.getService('DocumentStore') }));
    context.registerCollection('FileContent', new FileContentCollection({
        store: context.getService('ObjectStore'),
        bucket,
        maxUploadBytes,
    }));
}
