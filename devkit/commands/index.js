import AddCommand from './add.js';
import AdminMigrationsCommand from './admin/migrations.js';
import CheckCommand from './check.js';
import CloudflareProvisionCommand from './cloudflare/provision.js';
import DeployCommand from './deploy.js';
import DeployKeyGenerateCommand from './deploy-key/generate.js';
import DeployKeyRotateCommand from './deploy-key/rotate.js';
import DevCommand from './dev.js';
import EnvCreateCommand from './env/create.js';
import EnvListCommand from './env/list.js';
import GenerateCommand from './generate.js';
import LocalCreateCommand from './local/create.js';
import LocalDestroyCommand from './local/destroy.js';
import LocalListCommand from './local/list.js';
import LocalStartCommand from './local/start.js';
import MediaUploadCommand from './media/upload.js';
import NewCommand from './new.js';
import PublishCommand from './publish.js';
import ReleaseAssignCommand from './release/assign.js';
import ReleaseListCommand from './release/list.js';
import RemoveCommand from './remove.js';
import RenderCommand from './render.js';
import RoutesCommand from './routes.js';
import SecretsRotateCommand from './secrets/rotate.js';
import SecretsSetCommand from './secrets/set.js';
import createPlaceholderCommand from '../lib/placeholder-command.js';


/**
 * The first word of every two-word command name, with the one-line
 * description that help prints for the group.
 * @type {Object<string, string>}
 */
export const groups = Object.freeze({
    'agents': 'Agent harness files',
    'local': 'Throwaway local instances of the app',
    'release': 'Release history and emergency rollback',
    'media': 'Site media',
    'env': 'Environments and their branches',
    'cloudflare': 'Cloudflare resources, secrets, and custom domains',
    'secrets': 'Worker secrets',
    'deploy-key': 'The deploy key',
    'admin': 'Bootstrap and operations with the deploy key',
});

// Command name to command class, in the order help lists them. Static imports,
// rather than reading this directory, keep every command in the module graph
// when the CLI is loaded from a registry URL or compiled into one executable.
//
// A placeholder reserves the name of a command that is not built yet. It has
// no module: the section that builds the command adds one and registers it
// here in the placeholder's place. test/commands/tree.test.js pins every name.
export default Object.freeze({
    'new': NewCommand,
    'add': AddCommand,
    'remove': RemoveCommand,
    'upgrade': createPlaceholderCommand('Upgrade vendored code'),
    'generate': GenerateCommand,
    'agents sync': createPlaceholderCommand('Regenerate harness files'),

    'dev': DevCommand,
    'local create': LocalCreateCommand,
    'local start': LocalStartCommand,
    'local list': LocalListCommand,
    'local destroy': LocalDestroyCommand,
    'local seed': createPlaceholderCommand('Create the root admin of a local instance'),
    'local publish': createPlaceholderCommand('Publish content to a local instance'),

    'check': CheckCommand,
    'routes': RoutesCommand,
    'render': RenderCommand,

    'publish': PublishCommand,
    'deploy': DeployCommand,
    'release list': ReleaseListCommand,
    'release assign': ReleaseAssignCommand,
    'media upload': MediaUploadCommand,

    'env create': EnvCreateCommand,
    'env list': EnvListCommand,
    'cloudflare provision': CloudflareProvisionCommand,
    'secrets set': SecretsSetCommand,
    'secrets rotate': SecretsRotateCommand,
    'deploy-key generate': DeployKeyGenerateCommand,
    'deploy-key rotate': DeployKeyRotateCommand,

    'admin invite': createPlaceholderCommand('Invite an admin, with the deploy key'),
    'admin reset': createPlaceholderCommand('Reset an admin, with the deploy key'),
    'admin migrations': AdminMigrationsCommand,
    'admin jobs': createPlaceholderCommand('Inspect background jobs, with the deploy key'),
});
