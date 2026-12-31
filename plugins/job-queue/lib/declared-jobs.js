import { validateJobRegistry } from './job-registry.js';
import { AssertionError, assert } from '../../../kixx/assertions/mod.js';


// What a job module may export. The job's name comes from the manifest.
const JOB_MODULE_EXPORTS = [ 'description', 'handler', 'maxAttempts', 'timeoutSeconds', 'schedule' ];


/**
 * Builds the queue's registry from the jobs the manifests declare.
 * @param {import('../../../kixx/context/application-context.js').DeclaredJob[]} declaredJobs - `context.jobs`
 * @returns {Map<string, import('./job-registry.js').ResolvedJobEntry>} Entries by job name, in the given order
 * @throws {AssertionError} When a module's exports are invalid; the message names the job and its owner
 */
export function buildJobRegistry(declaredJobs) {
    const registry = new Map();

    for (const { owner, name, module } of declaredJobs) {
        const label = `Job "${ name }" (declared by ${ owner })`;

        // Refused, not ignored: it may be a mistyped setting.
        for (const key of Object.keys(module)) {
            assert(
                JOB_MODULE_EXPORTS.includes(key),
                `${ label } exports "${ key }"; a job module may export only ${ JOB_MODULE_EXPORTS.join(', ') }`,
            );
        }

        // Validated one at a time, so that a failure can name the owner.
        try {
            const [ entry ] = validateJobRegistry(new Map([ [ name, { ...module, name } ] ])).values();
            registry.set(name, entry);
        } catch (cause) {
            throw new AssertionError(`${ label } is invalid: ${ cause.message }`, { cause });
        }
    }

    return registry;
}
