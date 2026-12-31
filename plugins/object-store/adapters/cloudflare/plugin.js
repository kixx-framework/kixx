import ObjectStore from './lib/object-store.js';

export function register(context) {
    const { logger } = context;
    const { FixedLengthStream } = globalThis;

    context.registerService('ObjectStore', new ObjectStore({ logger, FixedLengthStream }));
}
