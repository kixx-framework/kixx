import path from 'node:path';

import ObjectStoreRouter from './lib/object-store-router.js';
import {
    assert,
    assertFunction,
    assertNonEmptyString,
    isPlainObject,
    isUndefined,
} from '../../../../kixx/assertions/mod.js';


export function register(context) {
    const { config, logger } = context;
    const storeConfig = config?.env?.OBJECT_STORE;

    assertNonEmptyString(
        storeConfig?.path,
        'object-store node adapter requires context.config.env.OBJECT_STORE.path',
    );
    assert(
        isPlainObject(storeConfig?.buckets),
        'object-store node adapter requires context.config.env.OBJECT_STORE.buckets',
    );
    assertFunction(
        config?.resolveFilepath,
        'object-store node adapter requires context.config.resolveFilepath',
    );

    // An absolute path is used as it is, so environments on one host can
    // point a bucket at one directory. resolveFilepath() would join it under
    // the data directory.
    const resolvePath = (configured) => {
        return path.isAbsolute(configured) ? configured : config.resolveFilepath(configured);
    };

    const buckets = {};

    for (const [ name, block ] of Object.entries(storeConfig.buckets)) {
        assert(isPlainObject(block), `OBJECT_STORE.buckets.${ name } must be an object`);

        if (isUndefined(block.path)) {
            buckets[name] = block;
        } else {
            assertNonEmptyString(block.path, `OBJECT_STORE.buckets.${ name }.path must be a non-empty string`);
            buckets[name] = { ...block, path: resolvePath(block.path) };
        }
    }

    context.registerService('ObjectStore', new ObjectStoreRouter({
        logger,
        path: resolvePath(storeConfig.path),
        buckets,
        sqliteOptions: storeConfig.sqliteOptions ?? {},
    }));
}
