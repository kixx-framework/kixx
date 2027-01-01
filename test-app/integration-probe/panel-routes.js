// The page the plugin adds to the Admin Panel, at /admin/integration-probe.
// Its route is nested in the admin plugin's, behind the sign-in, and is not
// behind the deploy key.
//
// The admin plugin isn't one of this plugin's dependencies: the registries
// import this module only where the panel is installed.
import HyperviewPageHandler from '../../kixx/hyperview/hyperview-page-handler.js';
import { authorize } from '../../plugins/admin/mod.js';


// Shows that the page's own handler ran: the adapter's name is in no content
// file.
function getProbePage(context, _request, response) {
    return response.updateProps({ probeTarget: context.getService('IntegrationProbe').target });
}


export default [
    {
        pattern: '{.:suffix}{/}',
        name: 'page',
        targets: [
            {
                name: 'show',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [
                    authorize([ { action: 'view', resource: 'urn:integration-probe:panel' } ]),
                    getProbePage,
                    HyperviewPageHandler({ baseTemplateId: 'admin.html', usePageCache: false }),
                ],
            },
        ],
    },
];
