import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import Record from '../../../kixx/key-value-store/base-key-value-store-record.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('BaseKeyValueStoreRecord', ({ it }) => {
    it('holds type and id as read-only metadata', () => {
        const record = new Record({ type: 'Session', id: 's1', attributes: { userId: 'u1' } });

        assertEqual('Session', record.type);
        assertEqual('s1', record.id);
        assertEqual('TypeError', catchError(() => {
            record.id = 'other';
        })?.name);
    });

    it('refuses a bad spec', () => {
        for (const spec of [
            null,
            { id: 's1', attributes: {} },
            { type: 'Session', attributes: {} },
            { type: 'Session', id: 's1', attributes: [] },
        ]) {
            assertEqual('AssertionError', catchError(() => new Record(spec))?.name, JSON.stringify(spec));
        }
    });

    it('reads and writes attributes', () => {
        const record = new Record({ type: 'Session', id: 's1', attributes: { a: 1 } });

        record.set('b', 2).merge({ c: 3 }).deepMerge({ nested: { d: 4 } });

        assertEqual(1, record.get('a'));
        assertEqual(2, record.get('b'));
        assertEqual(3, record.get('c'));
        assertEqual(4, record.get('nested').d);
        assertEqual('AssertionError', catchError(() => record.get(''))?.name);
        assertEqual('AssertionError', catchError(() => record.set('', 1))?.name);
        assertEqual('AssertionError', catchError(() => record.merge(null))?.name);
    });

    it('toDocument() and toObject() add type and id to a copy of the attributes', () => {
        const record = new Record({ type: 'Session', id: 's1', attributes: { a: 1, id: 'shadowed' } });
        const expected = JSON.stringify({ a: 1, id: 's1', type: 'Session' });

        assertEqual(expected, JSON.stringify(record.toDocument()));
        assertEqual(expected, JSON.stringify(record.toObject()));
        record.toObject().a = 2;
        assertEqual(1, record.get('a'));
    });

    it('fromRecord() keeps type and id out of the attributes', () => {
        class Session extends Record {}

        const record = Session.fromRecord({ type: 'Session', id: 's1', userId: 'u1' });

        assertEqual(true, record instanceof Session);
        assertEqual('u1', record.get('userId'));
        assertEqual(undefined, record.get('type'));
        assertEqual(JSON.stringify({ userId: 'u1', type: 'Session', id: 's1' }), JSON.stringify(record.toDocument()));
    });

    it('forWrite() builds the receiving class', () => {
        class Session extends Record {}

        const record = Session.forWrite({ type: 'Session', id: 's1', attributes: {} });
        assertEqual(true, record instanceof Session);
    });
});
