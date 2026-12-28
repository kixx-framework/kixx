import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { isIsoDateTime, parseIsoDateTime } from '../../../../plugins/doc-store/lib/iso-date-time.js';


const VALID = [
    '2026-12-17T08:30:00Z',
    '2026-12-17T08:30:00.123Z',
    '2026-12-17T08:30:00+05:30',
    '2026-12-17T08:30:00.5-08:00',
];

const INVALID = [
    undefined,
    null,
    '',
    42,
    new Date(),
    '2026-12-17',
    '2026-12-17T08:30:00',
    '2026-12-17 08:30:00Z',
    '2026-13-17T08:30:00Z',
    '2026-12-17T25:30:00Z',
    ' 2026-12-17T08:30:00Z',
];


describe('iso-date-time', ({ it }) => {
    it('parses a timezone-bearing ISO date-time', () => {
        for (const value of VALID) {
            const date = parseIsoDateTime(value);
            assert(date instanceof Date, value);
            assertEqual(new Date(value).getTime(), date.getTime(), value);
            assertEqual(true, isIsoDateTime(value), value);
        }
    });

    it('returns null for anything else', () => {
        for (const value of INVALID) {
            assertEqual(null, parseIsoDateTime(value), String(value));
            assertEqual(false, isIsoDateTime(value), String(value));
        }
    });
});
