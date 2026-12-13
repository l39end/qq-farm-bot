const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('compose 数据目录使用相对 bind mount，不再声明命名卷', () => {
    const compose = read('docker-compose.yml');
    assert.match(compose, /\$\{DATA_DIR:-\.\/data\}:\/app\/core\/data/);
    assert.match(compose, /NODE_IMAGE:-node:20-alpine/);
    assert.doesNotMatch(compose, /qq-farm-data/);
    assert.doesNotMatch(compose, /qq-farm-logs/);
    assert.doesNotMatch(compose, /^volumes:/m);
});

test('README 与更新器文档说明宿主机数据目录', () => {
    const readme = read('README.md');
    assert.match(readme, /DATA_DIR/);
    assert.match(readme, /\.\/data/);

    const updater = read('docs/updater.md');
    assert.match(updater, /\.\/data/);
    assert.match(updater, /DATA/);
});

test('.gitignore 忽略本地主机与凭据笔记', () => {
    const ignore = read('.gitignore');
    assert.match(ignore, /^10\.2\.1\.12\.txt$/m);
});
