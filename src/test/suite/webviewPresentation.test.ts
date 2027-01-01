import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Source checks only: the webview has no DOM test environment, so rendering is covered in the Chrome mock harness.
suite('Webview presentation', () => {
    const root = path.resolve(__dirname, '..', '..', '..');
    const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');
    let boardJs: string;
    let stylesCss: string;
    let graphCss: string;
    let pages: Array<[string, string]>;

    suiteSetup(() => {
        boardJs = read('src', 'webview', 'board.js');
        stylesCss = read('media', 'styles.css');
        graphCss = read('media', 'graph-styles.css');
        pages = [
            ['src/webview.ts', read('src', 'webview.ts')],
            ['scripts/visual-test-server.js', read('scripts', 'visual-test-server.js')]
        ];
    });

    const rule = (css: string, selector: string) => {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`));
        assert.ok(match, `${selector} rule not found`);
        return match[1];
    };

    test('toast text and background come from the same theme colour pair', () => {
        const toast = rule(stylesCss, '.toast');
        assert.match(toast, /background: var\(--vscode-notifications-background, var\(--vscode-editorWidget-background/);
        assert.match(toast, /[^-]color: var\(--vscode-notifications-foreground, var\(--vscode-editorWidget-foreground/);
        assert.doesNotMatch(toast, /background: (#|rgb)/);
        assert.match(rule(stylesCss, '.toast-btn'), /[^-]color: var\(--vscode-notificationLink-foreground/);
    });

    test('high-contrast light uses light native controls', () => {
        assert.match(stylesCss, /body\.vscode-light,\s*body\.vscode-high-contrast-light \{\s*color-scheme: light;/);
    });

    test('a toast can be announced from the page and from inside the modal dialog', () => {
        for (const [name, html] of pages) {
            const dialogEnd = html.indexOf('</dialog>', html.indexOf('id="detailDialog"'));
            const inDialog = html.match(/<div id="dialogToastStatus" class="visually-hidden" role="status"><\/div>/);
            const inPage = html.match(/<div id="toastStatus" class="visually-hidden" role="status"><\/div>/);
            assert.ok(inDialog?.index && inDialog.index < dialogEnd, `${name}: dialog status region`);
            assert.ok(inPage?.index && inPage.index > dialogEnd, `${name}: page status region`);
        }
        assert.doesNotMatch(rule(stylesCss, '.visually-hidden'), /display: none|visibility: hidden/);
    });

    test('the announcer is chosen when the message is written, not when the toast is raised', () => {
        const start = boardJs.indexOf('function announceToast(');
        const body = boardJs.slice(start, boardJs.indexOf('\n}', start));
        assert.match(body, /setTimeout\(\(\) => \{[\s\S]*detDialog\.open \? dialogToastStatusEl : toastStatusEl/);
    });

    test('each card shows its full escaped ID, copies it, and names it to screen readers', () => {
        assert.match(boardJs, /<span class="card-id copy-id" data-full-id="\$\{escapeHtml\(card\.id\)\}"[^>]*>\$\{escapeHtml\(card\.id\)\}<\/span>/);
        assert.match(boardJs, /closest\('\.card \.copy-id'\)/);
        assert.match(boardJs, /setAttribute\('aria-label', `Issue \$\{card\.id\}: \$\{card\.title\}`\)/);
        assert.match(rule(stylesCss, '.card-id'), /overflow-wrap: anywhere/);
    });

    test('the graph colours deferred issues, lists them in the legend, and has a fill for any other status', () => {
        assert.match(rule(graphCss, '.node-bg.status-deferred'), /fill: #/);
        assert.match(rule(graphCss, '.legend-color-box.status-deferred'), /background-color: #/);
        assert.match(rule(graphCss, '.node-bg'), /fill: #/);
        for (const [name, html] of pages) {
            assert.match(html, /legend-color-box status-deferred"><\/div>\s*<span class="legend-text">Deferred<\/span>/, name);
        }
    });

    test('graph node text follows the theme over fills faint enough to read it on', () => {
        for (const selector of ['.node-title', '.node-id', '.node-type']) {
            assert.match(rule(graphCss, selector), /fill: var\(--vscode-editor-foreground\);/, selector);
        }
        assert.deepStrictEqual(graphCss.match(/fill-opacity: [^;]+;/g), ['fill-opacity: 0.25;']);
        assert.match(rule(graphCss, '.node-bg'), /fill-opacity: 0\.25;/);
    });

    test('every innerHTML assignment is sanitized with purifyConfig', () => {
        const dir = path.join(root, 'src', 'webview');
        let assignments = 0;
        for (const file of fs.readdirSync(dir).filter(name => /\.(js|ts)$/.test(name))) {
            const source = read('src', 'webview', file);
            assert.doesNotMatch(source, /outerHTML\s*\+?=|insertAdjacentHTML|document\.write|\[\s*['"`]innerHTML/, file);
            const found = [...source.matchAll(/\.innerHTML\s*\+?=(?!=)\s*([\s\S]*?);[ \t]*(?:\}|\r?\n)/g)];
            assert.strictEqual(found.length, source.match(/\.innerHTML\s*\+?=(?!=)/g)?.length ?? 0, `${file}: an assignment could not be read`);
            assignments += found.length;
            for (const match of found) {
                assert.match(match[1], /^DOMPurify\.sanitize\((?:(?!, purifyConfig\))[\s\S])*, purifyConfig\)$/, `${file}: ${match[0].slice(0, 120)}`);
            }
        }
        assert.ok(assignments > 0);
    });

    test('labels and suggested titles keep their double quotes', () => {
        const source = read('src', 'webview', 'board.js');
        assert.deepStrictEqual(source.match(/data-label="[^"]*"/g), ['data-label="${safe(l)}"', 'data-label="${safe(l)}"']);
        const start = source.indexOf('function refreshStaticFormIssueDatalist(');
        const body = source.slice(start, source.indexOf('\n}', start));
        assert.ok(start > 0);
        assert.match(body, /option\.label = c\.title/);
        assert.doesNotMatch(body, /innerHTML|<option/);
    });
});
