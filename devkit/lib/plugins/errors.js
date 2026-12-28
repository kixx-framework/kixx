/**
 * The named refusals of installing a plugin. Each has a row in
 * `lib/exit-codes.js`, and each is thrown before anything is written.
 * @module plugins/errors
 */

import UsageError from '../usage-error.js';


/**
 * This kixx-dev carries the plugins of one Kixx version, and the project
 * runs another. `data` is `{ plugin, kixxDevVersion, projectVersion }`.
 */
export class KixxVersionMismatchError extends UsageError {
    static code = 'KixxVersionMismatch';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}

/**
 * The project's own Kixx refused the installation with the plugin added.
 * `data` is `{ plugin, plugins, kixxVersion, problems }`: `plugins` names
 * each plugin the run would have installed, dependencies first, and each
 * problem is `{ message, source }`.
 */
export class PluginNotInstallableError extends UsageError {
    static code = 'PluginNotInstallable';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}
