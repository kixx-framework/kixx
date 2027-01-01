import { isNonEmptyString, isString } from '../../../../kixx/assertions/mod.js';
import { ValidationError } from '../../../../kixx/errors/mod.js';
import BaseForm from '../../../../kixx/forms/base-form.js';
import {
    normalizeSecretStringAttribute,
    normalizeStringAttribute,
    normalizeLowerCaseStringAttribute,
    validateEmailAddressField,
} from '../../../../kixx/forms/form-fields.js';


/**
 * Normalizes and validates the initial new-admin-user registration fields.
 * @extends BaseForm
 */
export default class NewAdminUserForm extends BaseForm {

    /**
     * HttpTarget name used to compile the registration form action path.
     * @type {string}
     * @static
     * @readonly
     */
    static target = 'new-admin-user-form/post-form';

    /**
     * HTTP method used for browser form submissions.
     * @type {string}
     * @static
     * @readonly
     */
    static method = 'POST';

    /**
     * JSON Schema for accepted registration fields.
     * @type {Object}
     * @static
     * @readonly
     */
    static schema = {
        type: 'object',
        properties: {
            email_address: {
                type: 'string',
                format: 'email',
                label: 'Email address',
                // `inputType` drives the rendered <input type>; kept distinct from
                // `fieldType` so the template can choose a control independently.
                inputType: 'email',
                autocomplete: 'email',
                hint: 'Used to sign in to the admin panel.',
            },
            password: {
                type: 'string',
                minLength: 12,
                maxLength: 256,
                // writeOnly keeps the submitted password from being echoed back into
                // the re-rendered form on a validation error (see BaseForm#getFormContext).
                writeOnly: true,
                label: 'Password',
                inputType: 'password',
                autocomplete: 'new-password',
                hint: 'At least 12 characters.',
            },
            // Passthrough bearer token authorizing this signup. Carried from the
            // signup URL into a hidden field and re-posted; redeemability is
            // enforced by the consumeAdminInvite Transaction Script, not here.
            invite_token: {
                type: 'string',
                fieldType: 'hidden',
            },
        },
        required: [ 'email_address', 'password', 'invite_token' ],
    };

    /**
     * @param {Object} [attributes] - Raw submitted registration attributes.
     * @param {*} [attributes.email_address] - Email address input value.
     * @param {*} [attributes.password] - Password input value.
     * @param {*} [attributes.invite_token] - Bearer invite token carried from the signup URL.
     */
    constructor(attributes) {
        super();

        const {
            email_address,
            password,
            invite_token,
        } = attributes ?? {};

        this.email_address = normalizeLowerCaseStringAttribute(email_address);
        this.password = normalizeSecretStringAttribute(password);
        this.invite_token = normalizeStringAttribute(invite_token);
    }

    /**
     * Validates the normalized registration fields.
     * @returns {void}
     * @throws {ValidationError} When the email address, password, or invite token is missing or invalid.
     */
    validate() {
        const error = new ValidationError('The new user form contains invalid fields');
        const {
            minLength: passwordMinLength,
            maxLength: passwordMaxLength,
        } = this.constructor.schema.properties.password;

        validateEmailAddressField(error, this.email_address, 'email_address');

        if (!isString(this.password) || this.password.length === 0) {
            error.push('Password is required', 'password');
        } else if (this.password.length < passwordMinLength) {
            error.push(`Password must be at least ${ passwordMinLength } characters`, 'password');
        } else if (this.password.length > passwordMaxLength) {
            error.push(`Password must be no more than ${ passwordMaxLength } characters`, 'password');
        }

        if (!isNonEmptyString(this.invite_token)) {
            error.push('Invite token is required', 'invite_token');
        }

        if (error.length) {
            throw error;
        }
    }

    /**
     * Creates the form from a parsed JSON:API resource and a bearer invite token.
     * @param {{ attributes: Object }} resource - Parsed resource from parseJsonApiResource().
     * @param {*} resource.attributes.emailAddress - Admin email address input value.
     * @param {*} resource.attributes.password - Admin password input value.
     * @param {*} inviteToken - Bearer invite token from the Authorization header.
     * @returns {NewAdminUserForm} Hydrated registration form.
     */
    static fromJsonApi(resource, inviteToken) {
        const { attributes } = resource ?? {};

        const {
            emailAddress,
            password,
        } = attributes ?? {};

        return new NewAdminUserForm({
            email_address: emailAddress,
            password,
            invite_token: inviteToken,
        });
    }
}
