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
});
