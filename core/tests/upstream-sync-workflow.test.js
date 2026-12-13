const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('上游同步工作流包含定时检查、合并、测试与推送', () => {
    const workflow = read('.github/workflows/upstream-sync.yml');
    assert.match(workflow, /cron: '17 \* \* \* \*'/);
    assert.match(workflow, /muyuewang\/qq-farm-bot-404/);
    assert.match(workflow, /git merge --no-edit/);
    assert.match(workflow, /git push origin HEAD:main/);
    assert.match(workflow, /pnpm -C core test/);
    assert.match(workflow, /pnpm -C web test/);
});

test('上游同步失败会创建 Issue，并支持 Bark 提醒', () => {
    const workflow = read('.github/workflows/upstream-sync.yml');
    assert.match(workflow, /BARK_URL/);
    assert.match(workflow, /gh issue create/);
    assert.match(workflow, /contents: write/);
    assert.match(workflow, /issues: write/);
});

test('同步文档说明开启方式与冲突处理', () => {
    const doc = read('docs/upstream-sync.md');
    assert.match(doc, /BARK_URL/);
    assert.match(doc, /Run workflow/);
    assert.match(doc, /git merge upstream\/main/);
    assert.match(doc, /Disable workflow/);

    const readme = read('README.md');
    assert.match(readme, /docs\/upstream-sync\.md/);

    const docsIndex = read('docs/README.md');
    assert.match(docsIndex, /upstream-sync\.md/);
});
