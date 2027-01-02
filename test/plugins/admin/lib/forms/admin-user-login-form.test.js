import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import AdminUserLoginForm from '../../../../../plugins/admin/lib/forms/admin-user-login-form.js';


const PASSWORD = 'a sufficiently long password';

function listErrors(attributes) {
    try {
        new AdminUserLoginForm({ email_address: 'admin@example.com', password: PASSWORD, ...attributes }).validate();
    } catch (error) {
        assertEqual('ValidationError', error.name);
        return error.errors.map(({ source, message }) => `${ source }: ${ message }`).join();
    }
    return '';
}


describe('AdminUserLoginForm', ({ it }) => {

    it('normalizes the email address, and keeps the password as it was typed', () => {
        const formData = new FormData();
        formData.set('email_address', ' Admin@Example.COM ');
        formData.set('password', '  Spaces Kept  ');

        const form = AdminUserLoginForm.fromFormData(formData);

        assertEqual('admin@example.com', form.email_address);
        assertEqual('  Spaces Kept  ', form.password);
    });

    it('accepts a password of 12 to 256 characters', () => {
        assertEqual('', listErrors({}));
        assertEqual('', listErrors({ password: 'x'.repeat(12) }));
        assertEqual('', listErrors({ password: 'x'.repeat(256) }));
        assertEqual('password: Password must be at least 12 characters', listErrors({ password: 'x'.repeat(11) }));
        assertEqual('password: Password must be no more than 256 characters', listErrors({ password: 'x'.repeat(257) }));
    });

    it('requires both fields', () => {
        for (const value of [ undefined, '', null, 42 ]) {
            assertEqual('password: Password is required', listErrors({ password: value }));
            assertEqual('email_address: Email address is required', listErrors({ email_address: value }));
        }
        assertEqual('email_address: Email address must be valid', listErrors({ email_address: 'not-an-email' }));
    });

    it('renders with the sign-in target, and never with the password', () => {
        const targets = [];
        const context = {
            getHttpTarget(name) {
                targets.push(name);
                return { compilePathname: () => ({ pathname: '/login/admin/new' }) };
            },
        };
        const form = new AdminUserLoginForm({ email_address: 'admin@example.com', password: PASSWORD });
        const formContext = form.getFormContext(context);

        assertEqual('admin-login-form/post-form', targets.join());
        assertEqual('POST', formContext.method);
        assertEqual('/login/admin/new', formContext.url);
        assertEqual('admin@example.com', formContext.fields.email_address.value);
        assertEqual('current-password', formContext.fields.password.autocomplete);
        assert(!JSON.stringify(formContext).includes(PASSWORD));
    });
});
