import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import AdminInviteCreateForm, { AdminInviteRevokeForm } from '../../../../../plugins/admin/lib/forms/admin-invite-form.js';
import { useAdmin } from '../../helpers/admin-context.js';


function makeContext(context, expectedTarget) {
    return {
        getService: (name) => context.getService(name),
        getHttpTarget(name) {
            assertEqual(expectedTarget, name);
            return { compilePathname: () => ({ method: 'POST', pathname: '/a-pathname' }) };
        },
    };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('admin invite forms', ({ it }) => {
    it('offer every role an invite can give, and never Root Admin', async () => {
        await useAdmin(async (context) => {
            const formContext = new AdminInviteCreateForm()
                .getFormContext(makeContext(context, 'admin-panel/invites/create-invite'));

            assertEqual('POST', formContext.method);
            assertEqual('/a-pathname', formContext.url);
            assertEqual('Role', formContext.fields.role_id.label);
            assertEqual(
                'developer=Developer,admin=Admin,editor=Editor',
                formContext.fields.role_id.options.map(({ value, label }) => `${ value }=${ label }`).join(),
            );
        });
    });

    it('require a role, and keep the one submitted', async () => {
        await useAdmin(async (context) => {
            for (const attributes of [ undefined, {}, { role_id: '  ' }, { role_id: 42 } ]) {
                const error = catchError(() => new AdminInviteCreateForm(attributes).validate());

                assertEqual('ValidationError', error?.name);
                assertEqual('role_id', error.errors[0].source);
            }

            const form = new AdminInviteCreateForm({ role_id: ' editor ' });
            form.validate();

            const { fields } = form.getFormContext(makeContext(context, 'admin-panel/invites/create-invite'));
            assertEqual('editor', fields.role_id.value);
        });
    });

    it('read the id of the invite to revoke, whatever it is', () => {
        const formData = new FormData();
        formData.set('invite_id', ' an-id ');

        assertEqual('an-id', AdminInviteRevokeForm.fromFormData(formData).invite_id);
        assertEqual('', AdminInviteRevokeForm.fromFormData(new FormData()).invite_id ?? '');
    });
});
