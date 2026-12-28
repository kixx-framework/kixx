import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import Collection from '../../../kixx/key-value-store/base-key-value-store-collection.js';
import Record from '../../../kixx/key-value-store/base-key-value-store-record.js';
import { ValidationError } from '../../../kixx/errors/mod.js';


// A KeyValueStore stand-in: JSON values in a Map, with every call recorded.
function makeStore() {
    const values = new Map();
    const calls = [];

    return {
        values,
        calls,
        async get(_context, key, options) {
            calls.push([ 'get', key, options ]);
            return values.has(key) ? structuredClone(values.get(key)) : null;
        },
        async put(_context, key, value, options) {
            calls.push([ 'put', key, options ]);
            values.set(key, structuredClone(value));
        },
        async delete(_context, key) {
            calls.push([ 'delete', key ]);
            values.delete(key);
        },
    };
}

class SessionRecord extends Record {

    get userId() {
        return this.get('userId');
    }

    validate() {
        if (!this.get('userId')) {
            const error = new ValidationError('Invalid session');
            error.push('userId is required', 'userId');
            throw error;
        }
    }
}

class SessionCollection extends Collection {
    static TYPE = 'Session';
    static Record = SessionRecord;
}

const context = {};

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('BaseKeyValueStoreCollection', ({ it }) => {
    it('requires a store and an overridden TYPE', () => {
        let error = catchError(() => new SessionCollection({}));
        assertEqual('AssertionError', error?.name);
        assertMatches('db', error.message);

        error = catchError(() => new Collection({ db: makeStore() }));
        assertEqual('AssertionError', error?.name);
        assertMatches('TYPE', error.message);
    });

    it('exposes its type and Record class', () => {
        const sessions = new SessionCollection({ db: makeStore() });
        assertEqual('Session', sessions.type);
        assertEqual(SessionRecord, sessions.Record);
    });

    it('puts a plain object as JSON at <type>_<id>, and gets it back as a Record', async () => {
        const db = makeStore();
        const sessions = new SessionCollection({ db });

        const written = await sessions.put(context, { id: 's1', type: 'Ignored', userId: 'u1' }, { ttlSeconds: 3600 });

        assert(written instanceof SessionRecord);
        assertEqual('s1', written.id);
        assertEqual('Session', written.type);

        const [ , key, options ] = db.calls[0];
        assertEqual('Session_s1', key);
        assertEqual('json', options.type, 'the type is forced to json');
        assertEqual(3600, options.ttlSeconds, 'expiration options pass through');
        assertEqual(JSON.stringify({ userId: 'u1', type: 'Session', id: 's1' }), JSON.stringify(db.values.get('Session_s1')));

        const read = await sessions.get(context, 's1');
        assert(read instanceof SessionRecord);
        assertEqual('u1', read.userId);
        assertEqual('json', db.calls[1][2].type);
    });

    it('generates an id when the input has none', async () => {
        const sessions = new SessionCollection({ db: makeStore() });
        const written = await sessions.put(context, { userId: 'u1' });

        assertMatches(/^[0-9a-f-]{36}$/, written.id);
    });

    it('uses a subclass\'s generateUniqueId()', async () => {
        class Derived extends SessionCollection {
            generateUniqueId(attributes) {
                return `user-${ attributes.userId }`;
            }
        }

        const written = await new Derived({ db: makeStore() }).put(context, { userId: 'u1' });
        assertEqual('user-u1', written.id);
    });

    it('validates before writing', async () => {
        const db = makeStore();
        const error = await catchRejection(new SessionCollection({ db }).put(context, { id: 's1' }));

        assertEqual('ValidationError', error?.name);
        assertEqual(0, db.values.size);
    });

    it('accepts a Record instance and refuses other input', async () => {
        const sessions = new SessionCollection({ db: makeStore() });
        const record = new SessionRecord({ type: 'Session', id: 's2', attributes: { userId: 'u2' } });

        assertEqual(record, await sessions.put(context, record));

        const error = await catchRejection(sessions.put(context, 'nope'));
        assertEqual('AssertionError', error?.name);
    });

    it('resolves null for a missing id, and deletes', async () => {
        const db = makeStore();
        const sessions = new SessionCollection({ db });

        assertEqual(null, await sessions.get(context, 'missing'));

        await sessions.put(context, { id: 's1', userId: 'u1' });
        await sessions.delete(context, 's1');

        assertEqual(null, await sessions.get(context, 's1'));
        assertEqual('delete', db.calls.at(-2)[0]);
    });

    it('refuses an empty id', async () => {
        const sessions = new SessionCollection({ db: makeStore() });

        assertEqual('AssertionError', (await catchRejection(sessions.get(context, '')))?.name);
        assertEqual('AssertionError', (await catchRejection(sessions.delete(context, '')))?.name);
    });
});
