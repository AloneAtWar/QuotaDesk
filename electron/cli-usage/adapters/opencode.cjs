// OpenCode 适配器:~/.local/share/opencode/opencode.db(SQLite),
// 解析逻辑与三层对账由公共模块 opencode-db.cjs 承担。
const { detectOpencodeRoots } = require('../paths.cjs');
const { collectOpencodeLikeDb } = require('./opencode-db.cjs');

const adapter = {
  id: 'opencode',
  displayName: 'OpenCode',
  iconKey: 'opencode',
  colorToken: 'coral',
  defaultRootLabels: ['~/.local/share/opencode'],

  detect: detectOpencodeRoots,

  collect(root, ctx) {
    return collectOpencodeLikeDb(root, ctx, {
      agent: 'opencode',
      displayName: 'OpenCode',
      dbFileName: 'opencode.db',
    });
  },
};

module.exports = adapter;
