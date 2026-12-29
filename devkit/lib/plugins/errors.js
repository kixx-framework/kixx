/**
 * The named refusals of installing and removing a plugin. Each has a row
 * in `lib/exit-codes.js`, and each is thrown before anything is written or
 * deleted.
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

/**
 * Another installed plugin depends on the plugin to remove. `data` is
 * `{ plugin, dependents }`: `dependents` names each plugin that depends on
 * it, dependencies first.
 */
export class PluginInUseError extends UsageError {
    static code = 'PluginInUse';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}

/**
 * The files of the plugin to remove are not the files the lockfile
 * records. `data` is `{ plugin, changed, missing, added }`: each a sorted
 * list of paths from the project root.
 */
export class PluginFilesEditedError extends UsageError {
    static code = 'PluginFilesEdited';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}
