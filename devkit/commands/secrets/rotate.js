import SecretsSetCommand from './set.js';


export default class SecretsRotateCommand extends SecretsSetCommand {

    static description = `
        Replace one of the app's secrets that is already set on an
        environment's Worker; a secret that isn't set is refused. The value
        comes from stdin, a masked prompt, or --dotenv, never from the
        command line
    `;

    static requiresTooling = true;

    static secretArguments = true;

    static positionals = SecretsSetCommand.positionals;

    static options = SecretsSetCommand.options;

    static mode = 'rotate';
}
