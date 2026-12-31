import { BaseDocumentStoreRecord, isIsoDateTime } from '../../../doc-store/mod.js';
import { ValidationError } from '../../../../kixx/errors/mod.js';
import {
    isBoolean,
    isNonEmptyString,
    isPlainObject,
    isString,
} from '../../../../kixx/assertions/mod.js';

/** Matches a file's id and a content generation. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HEADER_VALUE_PATTERN = /^[\t\x20-\x7e\x80-\xff]+$/u;
// In Unicode mode, valid surrogate pairs match as a single code point outside
// this range. Only unpaired surrogates remain, which encodeURIComponent rejects.
const UNPAIRED_SURROGATE_PATTERN = /[\uD800-\uDFFF]/u;

// The complete content reference FileContentCollection#create() returns.
// Unknown members are rejected so a direct record edit cannot store extra data
// inside the reference.
const CONTENT_FIELDS = [ 'key', 'filename', 'contentType', 'etag', 'generation', 'length' ];

/** Stored metadata and the active immutable object reference for an admin file. */
export default class FileRecord extends BaseDocumentStoreRecord {

    static schema = {
        type: 'object',
        properties: {
            title: { type: [ 'string', 'null' ], maxLength: 200 },
            description: { type: [ 'string', 'null' ], maxLength: 2000 },
            isPublished: { type: 'boolean' },
            originalUploadedAt: { type: 'string', format: 'date-time' },
            content: { type: 'object' },
        },
        required: [ 'title', 'description', 'isPublished', 'originalUploadedAt', 'content' ],
    };

    /** @returns {void} @throws {ValidationError} When the record shape is invalid. */
    validate() {
        const error = new ValidationError('Invalid File record');
        validateOptionalText(error, this.get('title'), 'title', 200);
        validateOptionalText(error, this.get('description'), 'description', 2000);

        if (!isBoolean(this.get('isPublished'))) {
            error.push('File publication state must be boolean', 'isPublished');
        }
        if (!isIsoDateTime(this.get('originalUploadedAt'))) {
            error.push('File original upload date must be valid', 'originalUploadedAt');
        }
        validateContent(error, this.get('content'));

        if (error.length) {
            throw error;
        }
    }
}

function validateOptionalText(error, value, field, maximum) {
    if (value !== null && (!isString(value) || value.length > maximum)) {
        error.push(`File ${ field } must be null or at most ${ maximum } characters`, field);
    }
}

function validateContent(error, content) {
    if (!isPlainObject(content)) {
        error.push('File content must be an object', 'content');
        return;
    }
    for (const field of Object.keys(content)) {
        if (!CONTENT_FIELDS.includes(field)) {
            error.push(`File content ${ field } is not a recognized field`, `content.${ field }`);
        }
    }
    for (const field of CONTENT_FIELDS.filter((name) => name !== 'length')) {
        if (!isNonEmptyString(content[field])) {
            error.push(`File content ${ field } is required`, `content.${ field }`);
        }
    }
    // Downloads place contentType directly in a Web Headers value, whose
    // ByteString conversion rejects characters above U+00FF and CR/LF/NUL.
    if (isNonEmptyString(content.contentType) && !HEADER_VALUE_PATTERN.test(content.contentType)) {
        error.push('File content type must be a safe HTTP header value', 'content.contentType');
    }
    if (isNonEmptyString(content.filename) && UNPAIRED_SURROGATE_PATTERN.test(content.filename)) {
        error.push('File content filename must contain valid Unicode', 'content.filename');
    }
    if (!Number.isSafeInteger(content.length) || content.length < 0) {
        error.push('File content length must be a nonnegative safe integer', 'content.length');
    }
    if (isNonEmptyString(content.generation) && !UUID_PATTERN.test(content.generation)) {
        error.push('File content generation must be a UUID', 'content.generation');
    }
}
