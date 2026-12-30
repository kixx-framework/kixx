import { ValidationError } from '../../../../../kixx/errors/mod.js';
import { isString, isUndefined } from '../../../../../kixx/assertions/mod.js';

/** Validated optional admin-only metadata. */
export default class FileMetadataForm {

    static schema = {
        type: 'object',
        properties: {
            title: {
                type: [ 'string', 'null' ],
                maxLength: 200,
                label: 'Title',
                fieldType: 'text',
                hint: 'Falls back to the filename when left blank.',
            },
            description: {
                type: [ 'string', 'null' ],
                maxLength: 2000,
                label: 'Description',
                fieldType: 'textarea',
            },
        },
    };

    /**
     * @param {Object} [attributes] - Raw submitted metadata attributes.
     * @param {*} [attributes.title] - Operator-entered title.
     * @param {*} [attributes.description] - Operator-entered description.
     */
    constructor(attributes) {
        const { title, description } = attributes ?? {};
        this.title = normalizeOptionalStringAttribute(title);
        this.description = normalizeOptionalStringAttribute(description);
    }

    /** @returns {void} @throws {ValidationError} When metadata exceeds its bounds. */
    validate() {
        const error = new ValidationError('The file metadata is invalid');
        if (this.title !== null && (!isString(this.title) || this.title.length > 200)) {
            error.push('Title must be at most 200 characters', 'title');
        }
        if (this.description !== null && (!isString(this.description) || this.description.length > 2000)) {
            error.push('Description must be at most 2,000 characters', 'description');
        }
        if (error.length) {
            throw error;
        }
    }
}

// Trims a value, and turns a missing or blank one into null. Anything but a
// string is left for validate() to refuse.
function normalizeOptionalStringAttribute(value) {
    if (value === null || isUndefined(value)) {
        return null;
    }
    if (!isString(value)) {
        return value;
    }
    return value.trim() || null;
}
