import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Source checks only: the webview has no DOM test environment, so behaviour is covered in the Chrome mock harness.
suite('Structure section in the detail dialog', () => {
    const root = path.resolve(__dirname, '..', '..', '..');
    const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');
    let boardJs: string;

    const body = (start: string, end: string) => {
        const from = boardJs.indexOf(start);
        const to = boardJs.indexOf(end, from);
        assert.ok(from > 0 && to > from, `${start} not found`);
        return boardJs.slice(from, to);
    };

    suiteSetup(() => { boardJs = read('src', 'webview', 'board.js'); });

    test('the production and harness markup match', () => {
        const structure = (html: string) => {
            const match = /<div id="structureSection"[\s\S]*?(?=<datalist id="issueIdOptions">)/.exec(html);
            assert.ok(match, 'Structure section not found');
            return match[0].replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
        };
        const harness = read('scripts', 'visual-test-server.js').replace(/\\n' \+\r?\n'/g, '\n');
        assert.strictEqual(structure(harness), structure(read('src', 'webview.ts')));
    });

    test('each add field comes before its list', () => {
        const html = read('src', 'webview.ts');
        for (const [input, list] of [['newParentId', 'parentRelated'], ['newBlockerId', 'blockedByRelated'], ['newChildId', 'childrenRelated']]) {
            const field = html.indexOf(`id="${input}"`);
            assert.ok(field > 0 && field < html.indexOf(`id="${list}"`), `${input} should come before ${list}`);
        }
    });

    test('a refresh reply is checked against the open dialog before it is used', () => {
        const refresh = body('async function refreshRelationshipsFromBoard(', 'const visibleUnlinkButtons');
        const reply = refresh.indexOf('await postAsync("issue.getFull"');
        const guard = refresh.indexOf('if (!isLatest()) return;', reply);
        assert.ok(reply > 0 && guard > reply && guard < refresh.indexOf('card.parent = updated.parent'));
        assert.match(refresh, /isLatest = \(\) => isCurrentDialog\(\) && thisRefresh === relationshipRefreshes;/);
        assert.match(refresh.slice(refresh.indexOf('catch (err)')), /if \(!isLatest\(\)\) return;\s*const outOfDate = [^\n]*\s*showStructureNotice\(outOfDate\);/);
    });

    test('unlink is a named button, absent from Blocks and in read-only mode', () => {
        const row = body('function renderRelatedRow(', 'function relatedIssues(');
        assert.match(row, /if \(unlink && !readOnly\) \{\s*const button = textElement\('button'/);
        assert.match(row, /setAttribute\('aria-label', `Unlink \$\{row\.id\} as \$\{unlink\.name\}`\)/);
        assert.match(boardJs, /blocks: \{ container: '#blocksRelated', links: 'dependents' \}/);
    });

    test('a changed link drops every cached issue and reloads the dialog showing either end', () => {
        const changed = body('async function linkChanged(', 'function relatedIssues(');
        assert.match(changed, /cardStateLevel\.clear\(\);\s*linkChanges\+\+;/);
        assert.match(changed, /\[id, otherId\]\.includes\(openStructure\.id\)/);
        assert.strictEqual(boardJs.match(/await linkChanged\(/g)?.length, 4, 'set parent, add blocker, add child and unlink');
        assert.match(boardJs, /linkChanges === linkChangesBefore \? 'full' : 'minimal'/);
        assert.match(boardJs, /cardStateLevel\.get\(card\.id\) !== 'full'\) \{ refreshRelationshipsFromBoard\(\); \}/);
    });

    test('unlinking a child removes the link from the child', () => {
        assert.match(boardJs, /relation === "children" \? \{ id: relatedId, otherId: card\.id \} : \{ id: card\.id, otherId: relatedId \}/);
    });

    test('a held Enter key unlinks one issue', () => {
        assert.match(boardJs, /if \(e\.repeat && e\.key === "Enter" && e\.target\.closest\("\.unlink-btn"\)\) \{ e\.preventDefault\(\); \}/);
    });

    test('a redraw never moves focus to another issue\'s Unlink button, and one unlink runs at a time', () => {
        assert.match(boardJs, /const same = visibleUnlinkButtons\(focusedRelation\)\.find\(button => button\.dataset\.id === active\.dataset\.id\);\s*\(same \?\? form\.querySelector\(RELATIONSHIPS\[focusedRelation\]\.addInput\)\)\.focus/);
        assert.match(boardJs, /RELATIONSHIPS\[focusedRelation\]\.container\} summary`\)\?\.focus/);
        assert.match(boardJs, /unlinked && form\.contains\(unlinked\.button\)/);
        assert.match(boardJs, /if \(unlinkPending\) \{[^}]*\}\s*return;/);
    });

    test('one replaceable handler serves every Unlink button', () => {
        assert.match(boardJs, /structureSection\.onclick = /);
        assert.doesNotMatch(boardJs, /structureSection\.addEventListener/);
    });

    test('issue text is set as text, never as HTML', () => {
        assert.doesNotMatch(body('function textElement(', 'function refreshStaticFormLabels('), /innerHTML/);
    });
});
