import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { ValidationError } from '../../../kixx/errors/mod.js';
import {
    normalizeIntegerStringAttribute,
    normalizeLowerCaseStringAttribute,
    normalizeOptionalStringAttribute,
    normalizeSecretStringAttribute,
    normalizeStringAttribute,
    validateEmailAddressField,
} from '../../../kixx/forms/form-fields.js';


describe('form-fields', ({ describe }) => {

    describe('normalizeStringAttribute', ({ it }) => {
        it('trims a string', () => {
            assertEqual('Ada Lovelace', normalizeStringAttribute('  Ada Lovelace\n'));
            assertEqual('', normalizeStringAttribute('   '));
        });

        it('returns missing and non-string values unchanged', () => {
            assertUnchanged(normalizeStringAttribute);
            assertEqual('', normalizeStringAttribute(''));
        });
    });

    describe('normalizeSecretStringAttribute', ({ it }) => {
        it('keeps surrounding whitespace', () => {
            assertEqual('  pass word ', normalizeSecretStringAttribute('  pass word '));
        });

        it('returns missing and non-string values unchanged', () => {
            assertUnchanged(normalizeSecretStringAttribute);
        });
    });

    describe('normalizeLowerCaseStringAttribute', ({ it }) => {
        it('trims and lowercases a string', () => {
            assertEqual('ada@example.com', normalizeLowerCaseStringAttribute(' Ada@Example.COM '));
        });

        it('returns missing and non-string values unchanged', () => {
            assertUnchanged(normalizeLowerCaseStringAttribute);
        });
    });

    describe('normalizeOptionalStringAttribute', ({ it }) => {
        it('trims a string', () => {
            assertEqual('a note', normalizeOptionalStringAttribute(' a note '));
        });

        it('collapses missing and blank input to null', () => {
            for (const value of [ undefined, null, '', ' \t\n' ]) {
                assertEqual(null, normalizeOptionalStringAttribute(value));
            }
        });

        it('returns a non-string value unchanged', () => {
            assertEqual(7, normalizeOptionalStringAttribute(7));
        });
    });

    describe('normalizeIntegerStringAttribute', ({ it }) => {
        it('parses a string of digits', () => {
            assertEqual(604800, normalizeIntegerStringAttribute(' 604800 ', 60));
            assertEqual(0, normalizeIntegerStringAttribute('0', 60));
        });

        it('takes the default for missing and blank input', () => {
            for (const value of [ undefined, null, '', '  ' ]) {
                assertEqual(60, normalizeIntegerStringAttribute(value, 60));
            }
        });

        it('returns a string that is not all digits trimmed, not partly parsed', () => {
            assertEqual('604800abc', normalizeIntegerStringAttribute(' 604800abc ', 60));
            assertEqual('-1', normalizeIntegerStringAttribute('-1', 60));
            assertEqual('1.5', normalizeIntegerStringAttribute('1.5', 60));
        });

        it('returns a non-string value unchanged', () => {
            assertEqual(7, normalizeIntegerStringAttribute(7, 60));
        });
    });

    describe('validateEmailAddressField', ({ it }) => {
        it('accepts an email address', () => {
            assertEqual(0, collectErrors('ada@example.com').length);
        });

        it('reports a missing value against the named field', () => {
            for (const value of [ undefined, null, '' ]) {
                const { errors } = collectErrors(value);

                assertEqual(1, errors.length);
                assertEqual('Email address is required', errors[0].message);
                assertEqual('email_address', errors[0].source);
            }
        });

        it('reports a malformed value against the named field', () => {
            for (const value of [ 'ada', 'ada@example', 'ada @example.com', 'a@b@example.com' ]) {
                const { errors } = collectErrors(value);

                assertEqual(1, errors.length);
                assertEqual('Email address must be valid', errors[0].message);
                assertEqual('email_address', errors[0].source);
            }
        });
    });
});

function assertUnchanged(normalize) {
    const list = [ 'a' ];

    for (const value of [ undefined, null, 7, list ]) {
        assertEqual(value, normalize(value));
    }
}

function collectErrors(value) {
    const error = new ValidationError('The form contains invalid fields');
    validateEmailAddressField(error, value, 'email_address');
    return error;
}
