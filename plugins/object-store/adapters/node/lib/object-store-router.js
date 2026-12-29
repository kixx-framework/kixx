import ObjectStore from './object-store.js';
import { isUndefined } from '../../../../../kixx/assertions/mod.js';


/**
 * The object store on Node.js and Deno. It sends each call to the file system
 * store that holds the bucket: one store for every bucket under the configured
 * root, and one of its own for each bucket with a `path`.
 *
 * A bucket's own store keeps its files, its manifest, and its staged writes
 * under its own path, so the directory is complete in itself and environments
 * on one host can share it.
 *
 * @implements {import('../../../lib/object-store/object-store-interface.js').ObjectStoreInterface}
 */
export default class ObjectStoreRouter {

    #rootStore = null;

    // Bucket name → the store of a bucket with its own path.
    #ownStores = new Map();

    /**
     * @param {Object} options
     * @param {import('../../../../../kixx/logger/logger.js').default} options.logger
     * @param {string} options.path - Absolute root directory of every bucket with no `path`
     * @param {Object} options.buckets - Bucket allow-list: `{ [name]: { path, directory } }`, both optional. A `path` is absolute.
     * @param {Object} [options.sqliteOptions] - Options for each manifest's `DatabaseSync`
     * @throws {AssertionError} When an option is missing or a bucket's name is not a safe directory name
     */
    constructor(options) {
        const { logger, path, buckets, sqliteOptions } = options ?? {};
        const rootBuckets = {};

        for (const [ name, block ] of Object.entries(buckets)) {
            if (isUndefined(block.path)) {
                rootBuckets[name] = block;
            } else {
                this.#ownStores.set(name, new ObjectStore({
                    logger,
                    path: block.path,
                    buckets: { [name]: block },
                    sqliteOptions,
                }));
            }
        }

        this.#rootStore = new ObjectStore({ logger, path, buckets: rootBuckets, sqliteOptions });
    }

    put(context, bucket, key, body, options) {
        return this.#getStore(bucket).put(context, bucket, key, body, options);
    }

    get(context, bucket, key) {
        return this.#getStore(bucket).get(context, bucket, key);
    }

    head(context, bucket, key) {
        return this.#getStore(bucket).head(context, bucket, key);
    }

    delete(context, bucket, key) {
        return this.#getStore(bucket).delete(context, bucket, key);
    }

    list(context, bucket, options) {
        return this.#getStore(bucket).list(context, bucket, options);
    }

    /**
     * Closes every store. Safe to call more than once.
     * @returns {void}
     */
    close() {
        for (const store of [ this.#rootStore, ...this.#ownStores.values() ]) {
            store.close();
        }
    }

    // The root store refuses a bucket nobody configured, as the port requires.
    #getStore(bucket) {
        return this.#ownStores.get(bucket) ?? this.#rootStore;
    }
}
