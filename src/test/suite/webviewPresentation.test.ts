import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Source checks only: the webview has no DOM test environment, so rendering is covered in the Chrome mock harness.
suite('Webview presentation', () => {
    const root = path.resolve(__dirname, '..', '..', '..');
    const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');
    let stylesCss: string;

    suiteSetup(() => {
        stylesCss = read('media', 'styles.css');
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
});
