import {
    AssertionError,
    isNonEmptyString,
    isPlainObject,
    toFriendlyString,
} from '../../../../kixx/assertions/mod.js';


/**
 * Mutable DTO wrapping one row of a table collection's table.
 *
 * Its attributes are the row's columns. Read and write them through `get`,
 * `set`, and `merge`; subclasses add domain getters that delegate to
 * `this.get(name)`, and a `validate()` the collection calls before it writes.
 */
export default class Record {

    #attributes;

    /**
     * @param {Object} attributes - Plain object of column values; retained by reference
     * @throws {AssertionError} When attributes is not a plain object
     */
    constructor(attributes) {
        if (!isPlainObject(attributes)) {
            throw new AssertionError(
                `Record constructor requires a plain attributes object (got ${ toFriendlyString(attributes) })`,
            );
        }

        this.#attributes = attributes;
    }

    /**
     * Wraps a row returned by the database in the receiving Record class.
     * @param {Object} row - Column values keyed by column name
     * @returns {Record} Instance of the receiving class, holding a copy of the row
     */
    static fromRow(row) {
        const RecordClass = this;
        return new RecordClass(Object.assign({}, row));
    }

    /**
     * Validates this record before a write.
     *
     * Subclasses override this method and throw a ValidationError when the
     * attributes violate record invariants. The base class accepts anything.
     *
     * @returns {void}
     * @throws {ValidationError} When the record is not valid for persistence
     */
    validate() { }

    /**
     * Reads an attribute.
     * @param {string} name - Attribute (column) name
     * @returns {*} Attribute value, or undefined when absent
     * @throws {AssertionError} When name is not a non-empty string
     */
    get(name) {
        if (!isNonEmptyString(name)) {
            throw new AssertionError(
                `Record#get() attribute name must be a non-empty string (got ${ toFriendlyString(name) })`,
            );
        }
        return this.#attributes[name];
    }

    /**
     * Sets an attribute.
     * @param {string} name - Attribute (column) name
     * @param {*} value - Attribute value
     * @returns {this} This record for chaining
     * @throws {AssertionError} When name is not a non-empty string
     */
    set(name, value) {
        if (!isNonEmptyString(name)) {
            throw new AssertionError(
                `Record#set() attribute name must be a non-empty string (got ${ toFriendlyString(name) })`,
            );
        }
        this.#attributes[name] = value;
        return this;
    }

    /**
     * Shallowly merges own enumerable attributes into this record.
     * @param {Object} patch - Plain object of attribute values
     * @returns {this} This record for chaining
     * @throws {AssertionError} When patch is not a plain object
     */
    merge(patch) {
        if (!isPlainObject(patch)) {
            throw new AssertionError(
                `Record#merge() patch must be a plain object (got ${ toFriendlyString(patch) })`,
            );
        }
        Object.assign(this.#attributes, patch);
        return this;
    }

    /**
     * Reformats this record into a plain JavaScript Object.
     * @returns {Object} Shallow copy of the attributes
     */
    toObject() {
        return Object.assign({}, this.#attributes);
    }
}
