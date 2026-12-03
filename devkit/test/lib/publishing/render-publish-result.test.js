import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { renderPublishResult } from '../../../lib/publishing/render-publish-result.js';
import { CONSOLE_LINE_WIDTH } from '../../../lib/text-wrap.js';


const HEAD = 'a'.repeat(40);

// What runPublish() resolves for a content-only publish to the running build.
function makeResult(overrides) {
    return {
        environment: 'production',
        origin: 'https://www.example.com',
        branch: 'main',
        dryRun: false,
        intent: 'publish',
        buildId: 'build-1',
        runningBuildId: 'build-1',
        releaseId: 'release-new',
        assignmentId: 'assignment-2',
        sourceRevision: HEAD,
        codeFingerprint: `kxfp1:${ '1'.repeat(64) }`,
        forced: false,
        forceReason: null,
        unchanged: false,
        objects: { total: 3, matched: 2, uploaded: 1 },
        uploadedResources: [ { type: 'PageTemplate', pathname: '/page.html', hash: 'hash-page', size: 12 } ],
        unmatchedFiles: [],
        ...overrides,
    };
}

function facts({ release = 'release-new', objects = '3 total; 2 already stored; 1 uploaded' } = {}) {
    const lines = [
        'Environment:  production',
        'Site origin:  https://www.example.com',
        'Branch:       main',
        `Commit:       aaaaaaaaaaaa (${ HEAD })`,
    ];

    if (release) {
        lines.push(`Release:      ${ release }`);
    }

    lines.push(`Objects:      ${ objects }`);

    return lines;
}


describe('publishing/render-publish-result', ({ it }) => {

    it('shows a content-only publish: the build, the facts, and that the site serves it now', () => {
        assertEqual(
            [
                'Content-only publish to build "build-1".',
                '',
                ...facts(),
                '',
                'The site is serving this content now.',
                '',
            ].join('\n'),
            renderPublishResult(makeResult()),
        );
    });

    it('says a pre-stage of another build goes live when the server starts with that BUILD_ID', () => {
        const text = renderPublishResult(makeResult({ intent: 'prestage', buildId: 'build-2' }));

        assertEqual(
            [
                'Pre-staged build "build-2".',
                '',
                ...facts(),
                '',
                'The content is staged. It goes live when the server starts with',
                'BUILD_ID=build-2.',
                '',
            ].join('\n'),
            text,
        );
    });

    it('says the same when the server runs no build', () => {
        const text = renderPublishResult(makeResult({ intent: 'prestage', buildId: 'build-2', runningBuildId: null }));

        assertMatches('It goes live when the server starts with BUILD_ID=build-2.', text.replace(/\s+/g, ' '));
    });

    it('says a pre-stage of the running build is being served now', () => {
        const text = renderPublishResult(makeResult({ intent: 'prestage' }));

        assertMatches('Pre-staged build "build-1".\n', text);
        assertMatches(
            '\n\nBuild "build-1" is the build the server runs, so the site is serving this\ncontent now.\n',
            text,
        );
        assertNotMatches('BUILD_ID=', text);
    });

    it('says the site already served the content when the build already pointed at the Release', () => {
        const text = renderPublishResult(makeResult({ unchanged: true, objects: { total: 3, matched: 3, uploaded: 0 } }));

        assertEqual(
            [
                'Content-only publish to build "build-1".',
                '',
                ...facts({ objects: '3 total; 3 already stored; 0 uploaded' }),
                '',
                'Build "build-1" already pointed at this Release, so the site was already serving',
                'this content. The commit it is live from is now this one.',
                '',
            ].join('\n'),
            text,
        );
    });

    it('says the same of a pre-stage of the running build that changed nothing', () => {
        const text = renderPublishResult(makeResult({ intent: 'prestage', unchanged: true })).replace(/\s+/g, ' ');

        assertMatches(
            'Build "build-1" is the build the server runs, and it already pointed at this Release, so the site was '
            + 'already serving this content. The commit it is live from is now this one.',
            text,
        );
    });

    it('says the content was already staged when a pre-stage of another build changed nothing', () => {
        const text = renderPublishResult(makeResult({ intent: 'prestage', buildId: 'build-2', unchanged: true }))
            .replace(/\s+/g, ' ');

        assertMatches(
            'Build "build-2" already pointed at this Release, so the content was already staged. It goes live when '
            + 'the server starts with BUILD_ID=build-2.',
            text,
        );
        assertNotMatches('serving', text);
    });

    it('shows a dry run as what would happen, with no Release, and says nothing was written', () => {
        const result = makeResult({ dryRun: true, releaseId: null, assignmentId: null });

        assertEqual(
            [
                'Dry run of a content-only publish to build "build-1".',
                '',
                ...facts({ release: null, objects: '3 total; 2 already stored; 1 to upload' }),
                '',
                'Every check passed. Nothing was written.',
                '',
            ].join('\n'),
            renderPublishResult(result),
        );
    });

    it('shows a dry run of a pre-stage, and claims nothing about what the build points at', () => {
        const text = renderPublishResult(makeResult({
            dryRun: true,
            intent: 'prestage',
            buildId: 'build-2',
            releaseId: null,
            assignmentId: null,
        }));

        assertMatches('Dry run of a pre-stage of build "build-2".\n', text);
        assertMatches('\nEvery check passed. Nothing was written.\n', text);
        assertNotMatches('Release', text);
        assertNotMatches('already', text.replace('already stored', ''));
        assertNotMatches('serving', text);
    });

    it('says an override was recorded, with its reason', () => {
        const text = renderPublishResult(makeResult({ forced: true, forceReason: 'The Studio edit is being replaced' }));

        assertEqual(
            [
                'Content-only publish to build "build-1".',
                '',
                ...facts(),
                '',
                '--force overrode the check that this commit contains the commit the site was',
                'serving. The override is recorded with the publish. Reason: The Studio edit is',
                'being replaced',
                '',
                'The site is serving this content now.',
                '',
            ].join('\n'),
            text,
        );
    });

    it('says a dry run would record the override', () => {
        const text = renderPublishResult(makeResult({
            dryRun: true,
            releaseId: null,
            assignmentId: null,
            forced: true,
            forceReason: 'why',
        })).replace(/\s+/g, ' ');

        assertMatches(
            '--force would override the check that this commit contains the commit the site is serving, and the '
            + 'override would be recorded with the publish. Reason: why',
            text,
        );
        assertNotMatches('overrode', text);
    });

    it('says nothing of an override when none was sent', () => {
        assertNotMatches('--force', renderPublishResult(makeResult()));
    });

    it('lists the files no content rule matched, as information', () => {
        const one = renderPublishResult(makeResult({ unmatchedFiles: [ 'templates/README.md' ] }));
        const two = renderPublishResult(makeResult({ unmatchedFiles: [ 'templates/README.md', 'pages/notes.txt' ] }));

        assertMatches(
            '\n\n1 file matches no content rule (information, not a problem):\n  templates/README.md\n\n',
            one,
        );
        assertMatches(
            '\n\n2 files match no content rule (information, not a problem):\n  templates/README.md\n  pages/notes.txt\n\n',
            two,
        );
    });

    it('never wraps a fact, so a long commit id or path can be copied', () => {
        const sha256 = 'b'.repeat(64);
        const filepath = `pages/${ 'deep/'.repeat(20) }page.html`;
        const text = renderPublishResult(makeResult({ sourceRevision: sha256, unmatchedFiles: [ filepath ] }));

        assertMatches(`\nCommit:       bbbbbbbbbbbb (${ sha256 })\n`, text);
        assertMatches(`\n  ${ filepath }\n`, text);
    });

    it('wraps its sentences to the console width', () => {
        const text = renderPublishResult(makeResult({ forced: true, forceReason: 'word '.repeat(60).trim() }));
        const sentences = text.split('\n\n').slice(2).join('\n');

        for (const line of sentences.split('\n')) {
            assert(line.length <= CONSOLE_LINE_WIDTH, line);
        }
    });

    it('ends with one newline', () => {
        const text = renderPublishResult(makeResult());

        assert(text.endsWith('.\n') && !text.endsWith('\n\n'), JSON.stringify(text.slice(-10)));
    });
});
