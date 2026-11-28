import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { formatProblems } from '../../../lib/content/format-problems.js';


describe('formatProblems()', ({ it }) => {

    it('prints one group per file, in the order each file first appears', () => {
        const lines = formatProblems([
            { code: 'template-syntax-error', message: 'Unclosed block "if"', filepath: 'pages/blog/page.html', page: '/blog' },
            { code: 'empty-template', message: 'The template is empty', filepath: 'templates/base/default.html' },
            { code: 'unregistered-helper', message: 'No helper named "shout"', filepath: 'pages/blog/page.html', helper: 'shout' },
        ]);

        assertEqual([
            'pages/blog/page.html',
            '  template-syntax-error: Unclosed block "if"',
            '  unregistered-helper: No helper named "shout"',
            'templates/base/default.html',
            '  empty-template: The template is empty',
        ].join('\n'), lines.join('\n'));
    });

    it('returns no line for no problem', () => {
        assertEqual(0, formatProblems([]).length);
    });

    it('returns no line for a value that is not an Array', () => {
        for (const value of [ undefined, null, 'problems', { length: 1 } ]) {
            assertEqual(0, formatProblems(value).length);
        }
    });

    it('still prints a problem with a missing field', () => {
        const lines = formatProblems([
            { message: 'Something is wrong', filepath: 'pages/a/page.html' },
            { code: 'limit-exceeded', filepath: 'pages/a/page.html' },
            { code: 'collision', message: 'Two files publish one path' },
            null,
            'a string',
            { code: 7, message: 8, filepath: 9 },
        ]);

        assertEqual([
            'pages/a/page.html',
            '  problem: Something is wrong',
            '  limit-exceeded',
            '(no file)',
            '  collision: Two files publish one path',
            '  problem',
            '  problem',
            '  problem',
        ].join('\n'), lines.join('\n'));
    });

    it('does not change the problems it is given', () => {
        const problems = [ Object.freeze({ code: 'a', message: 'b', filepath: 'c' }) ];

        Object.freeze(problems);

        assertEqual('c\n  a: b', formatProblems(problems).join('\n'));
    });
});
