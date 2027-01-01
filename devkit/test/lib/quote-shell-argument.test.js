import { describe } from 'kixx-test';
import { assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import { formatShellOption, quoteShellArgument } from '../../lib/quote-shell-argument.js';


describe('quoteShellArgument', ({ it }) => {
    it('leaves safe text as it is, and single-quotes the rest', () => {
        assertEqual('my-site', quoteShellArgument('my-site'));
        assertEqual('../a/b_c.d', quoteShellArgument('../a/b_c.d'));
        assertEqual('git@github.com:me/site.git', quoteShellArgument('git@github.com:me/site.git'));
        assertEqual('\'My Site\'', quoteShellArgument('My Site'));
        assertEqual('\'it\'\\\'\'s\'', quoteShellArgument('it\'s'));
        assertEqual('\'a;b\'', quoteShellArgument('a;b'));
        assertEqual('\'\'', quoteShellArgument(''));
    });

    it('quotes a value whose first character a shell would expand', () => {
        assertEqual('\'~kris\'', quoteShellArgument('~kris'));
        assertEqual('\'=ls\'', quoteShellArgument('=ls'));
        assertEqual('a=b~c', quoteShellArgument('a=b~c'));
    });
});

describe('formatShellOption', ({ it }) => {
    it('joins a value that starts with "-" to its option', () => {
        assertEqual('--name send-digest', formatShellOption('--name', 'send-digest'));
        assertEqual('--name \'a b\'', formatShellOption('--name', 'a b'));
        assertEqual('--name=-x', formatShellOption('--name', '-x'));
        assertEqual('--name=\'-x y\'', formatShellOption('--name', '-x y'));
    });
});
