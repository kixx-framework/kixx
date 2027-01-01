# Forms

Turning untrusted input into a validated value, rendering HTML forms, and protecting them against cross-site request forgery.

| Module | Holds |
|---|---|
| `base-form.js` | `BaseForm`, the base class of an HTML form |
| `form-fields.js` | Helpers that normalize and validate one submitted field |
| `csrf.js` | CSRF helpers for request handlers, and `isSecureRequest()` |
| `csrf-token-signer.js` | `CsrfTokenSigner`, which signs and verifies the tokens |

Module paths here are from core's directory, which is `kixx/` in a project. The threat model behind the CSRF helpers, and its tradeoffs, are in the Kixx repository's `docs/cross-site-request-forgery.md`.

## What Every Form Has

All input (HTML forms, JSON:API, webhooks, external APIs) goes through a form. A form turns an untrusted payload into a normalized, validated value for a Transaction Script. Keep domain logic, storage, and CSRF out of forms.

- **`static schema`**: JSON Schema for accepted fields. It is the source of truth: `validate()` reads its bounds (`minLength`, `maxLength`, `enum`) rather than repeating literals, and HTML forms render from it.
- **A normalizing `constructor(attributes)`**: destructures `attributes ?? {}` and normalizes each field (trim, lowercase, absent to `null`), but **preserves invalid input** so `validate()` can report it.
- **`validate()`**: pushes every field error onto one `ValidationError` with `error.push(message, field)` and throws only if `error.length` is non-zero, so the re-rendered form shows every problem.
- **`from*()` static constructors**: `fromFormData(formData)` (from `BaseForm`) and/or `fromJsonApi(resource)`.
- **`toJSON()`**: the plain value object for the Transaction Script, mapping UI fields onto the domain shape when they differ. Required for API forms and when shapes differ; otherwise pass the validated form itself.

One file may export a primary form (`default`) and a companion (named), such as a per-row revoke form with its own `static target` and a single hidden id field. A form with no user-entered fields still exists to carry CSRF and its action URL, with `properties: {}`.

## HTML Forms

HTML forms extend `BaseForm` and declare `static target` (the `HttpTarget` name the form posts to), `static method` (usually `'POST'`), and `static schema`.

`app/forms/contact-form.js`:

```js
import BaseForm from '../../kixx/forms/base-form.js';
import { normalizeLowerCaseStringAttribute, validateEmailAddressField } from '../../kixx/forms/form-fields.js';
import { ValidationError } from '../../kixx/errors/mod.js';

export default class ContactForm extends BaseForm {

    static target = 'contact/post-form';

    static method = 'POST';

    static schema = {
        type: 'object',
        properties: {
            email_address: { type: 'string', fieldType: 'text', inputType: 'email', label: 'Email address' },
        },
    };

    constructor(attributes) {
        super();

        const { email_address } = attributes ?? {};
        this.email_address = normalizeLowerCaseStringAttribute(email_address);
    }

    validate() {
        const error = new ValidationError('The contact form contains invalid fields');

        validateEmailAddressField(error, this.email_address, 'email_address');

        if (error.length) {
            throw error;
        }
    }
}
```

`getFormContext(context, error)` builds the template context: it compiles the action URL from `target` (passing the form so route params hydrate) and maps each schema property to a field with its value, metadata, and error. Pass the caught `ValidationError` for field errors, or a code string for a form-level message.

**Never override `getFormContext()`.** It owns action compilation, error projection, and `writeOnly` omission; patching its output can echo a submitted password back into the page. The only extension points are:

- **`getDynamicFieldMetadata(context)`**: returns metadata keyed by field name, merged over the schema, for values known only at request time, such as the `options` of a select that come from a registry. It is synchronous; load any I/O in the handler and store it on the form. `name`, `value`, and `error` are applied after it, so it cannot defeat `writeOnly` or forge errors. Keys for undeclared fields throw.
- **`static fromFormData(formData)`**: override for multi-value, file, or array fields that need `formData.getAll()`. The default takes the last value of each field.

```js
getDynamicFieldMetadata() {
    const options = this.topics.map((topic) => ({ value: topic.id, label: topic.name }));
    return { topic_id: { options } };
}
```

Schema properties carry render metadata that templates read:

| Key | Meaning |
|---|---|
| `label`, `hint` | Control label and help text |
| `fieldType` | Control kind: `text`, `textarea`, `select`, `hidden` |
| `inputType` | HTML `<input type>`, e.g. `email`, `password` |
| `autocomplete` | Autofill hint, e.g. `new-password` |
| `options` | `{ value, label }` pairs for selects |
| `writeOnly: true` | **Security:** the value is never echoed into the render context, so a password is not re-rendered after a validation error |

## API-Only Forms

JSON:API-only forms do not extend `BaseForm` and have no `target`, `method`, or `getFormContext()`. `fromJsonApi(resource)` is their entry point and reads `resource.attributes` itself. A form serving both HTML and JSON:API extends `BaseForm` and adds `fromJsonApi()`.

```js
export default class CreateNoteForm {

    static schema = {
        type: 'object',
        properties: {
            description: { type: [ 'string', 'null' ] },
        },
    };

    constructor(attributes) {
        const { description } = attributes ?? {};
        this.description = normalizeOptionalStringAttribute(description);
    }

    validate() {
        const error = new ValidationError('The note contains invalid fields');

        if (this.description !== null && !isString(this.description)) {
            error.push('Description must be a string or null', 'description');
        }
        if (error.length) {
            throw error;
        }
    }

    toJSON() {
        return { description: this.description };
    }

    static fromJsonApi(resource) {
        return new CreateNoteForm(resource?.attributes);
    }
}
```

## Field Helpers

Use `form-fields.js` instead of hand-written normalization. Each normalizer returns unusable input unchanged so `validate()` can report it.

| Helper | Behavior |
|---|---|
| `normalizeStringAttribute(value)` | Trims |
| `normalizeLowerCaseStringAttribute(value)` | Trims and lowercases; use for emails |
| `normalizeSecretStringAttribute(value)` | Keeps a string exactly as entered, **without trimming**; use for passwords |
| `normalizeOptionalStringAttribute(value)` | Trims; absent or blank becomes `null` |
| `normalizeIntegerStringAttribute(value, defaultValue)` | All-digit string to integer; absent or blank becomes `defaultValue`; other strings returned trimmed |
| `validateEmailAddressField(error, value, name)` | Call from `validate()`; pushes an error for a missing or malformed email |

## CSRF Protection

Browser forms that mutate state or establish authentication must use `csrf.js`. Validate CSRF in the request handler before constructing the form or calling a Transaction Script.

| Helper | Use |
|---|---|
| `getCsrfFormContext(context, request, response, form, error)` | GET renders and every re-render. Returns `form.getFormContext()` plus `csrf.fieldName` and `csrf.token`, and sets the CSRF cookie. |
| `getCsrfToken(context, request, response)` | A page whose action forms share one token. Returns `{ fieldName, token }` and sets the CSRF cookie. |
| `validateCsrfFormData(context, request)` | POST handlers. Reads and returns `request.formData()` after validating. |
| `validateCsrfHeader(context, request)` | Raw upload bodies; checks the `x-kixx-csrf-token` header without reading the body |
| `renderWithFreshCsrf(context, request, response, { form, props, error, status })` | Re-render with status, props, and a fresh token in one call |
| `clearCsrfToken(request, response)` | After login or signup, once the real session cookie is set |
| `isSecureRequest(request)` | The one decision on a cookie's `Secure` attribute. Use it for every cookie you set beside the CSRF cookie. |

Request bodies are one-shot: after `validateCsrfFormData()`, never call `request.formData()`, `json()`, `text()`, or `arrayBuffer()`.

Render a page that carries a token with `usePageCache: false`: each render has a fresh one.

Render the field inside the protected `<form>`:

```html
{{#if form.csrf}}
<input type="hidden" name="{{ form.csrf.fieldName }}" value="{{ form.csrf.token }}">
{{/if}}
```

Tokens are stateless HMAC envelopes binding the browser's `sid` cookie and an expiry, so validation touches no storage. Each render mints a new token for the existing `sid`, and tokens are not spent on use: other tabs and forms stay valid, and a back-button resubmission is accepted. Rotating the signing secret invalidates every open form.

A token is rejected when the cookie or field is missing, or the token is forged, expired, or minted for a different `sid`. The resulting `ForbiddenError` (its `code` is `INVALID_CSRF_TOKEN_CODE`) would otherwise replace the page with a generic error page. Where the surface can recover, catch it and either re-render with a fresh token or redirect to the owning page with a notice code.

### The Signer Service

The helpers get the signer with `context.getService('CsrfTokenSigner')`. Core registers none, because core doesn't own the secret. Without one, rendering or validating a protected form throws.

- **With the admin plugin installed,** there is nothing to do: it declares `CSRF_TOKEN_SIGNING_SECRET` and registers the service.
- **Without it,** the app declares a secret in `app/app.json` and registers its own signer from this class.

```js
import CsrfTokenSigner from '../kixx/forms/csrf-token-signer.js';

export function register(context) {
    const secret = context.getEnvString('CSRF_TOKEN_SIGNING_SECRET');
    context.registerService('CsrfTokenSigner', new CsrfTokenSigner(secret));
}
```
