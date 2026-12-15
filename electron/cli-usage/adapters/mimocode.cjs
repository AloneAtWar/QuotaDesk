// MiMo Code 适配器:~/.local/share/mimocode/mimocode.db(SQLite,与 OpenCode 同源表结构)。
// 额外读取 external_import / claude_import 里的 message_ids 并跳过,防止从 Claude Code
// 等外部会话导入的历史消息在 claude 与 mimocode 两个渠道之间双计;同一导入会话里
// 后续在 MiMo Code 中新发的消息不在导入 ID 集合内,仍会正常统计。
const { detectMimocodeRoots } = require('../paths.cjs');
const { collectOpencodeLikeDb, tableExists, tableColumns } = require('./opencode-db.cjs');

const IMPORT_TABLES = ['external_import', 'claude_import'];

const loadImportedMessageIds = (db) => {
  const ids = new Set();
  for (const table of IMPORT_TABLES) {
    if (!tableExists(db, table) || !tableColumns(db, table).has('message_ids')) continue;
    let rows = [];
    try { rows = db.prepare(`SELECT message_ids FROM ${table} WHERE message_ids IS NOT NULL`).all(); }
    catch { continue; }
    for (const row of rows) {
      if (typeof row.message_ids !== 'string') continue;
      let parsed;
      try { parsed = JSON.parse(row.message_ids); } catch { continue; }
      if (!Array.isArray(parsed)) continue;
      for (const id of parsed) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
  }
  return ids;
};

const adapter = {
  id: 'mimocode',
  displayName: 'MiMo Code',
  iconKey: 'mimocode',
  colorToken: 'coral',
  defaultRootLabels: ['~/.local/share/mimocode'],

  detect: detectMimocodeRoots,

  collect(root, ctx) {
    return collectOpencodeLikeDb(root, ctx, {
      agent: 'mimocode',
      displayName: 'MiMo Code',
      dbFileName: 'mimocode.db',
      loadExcludedMessageIds: loadImportedMessageIds,
    });
  },
};

module.exports = adapter;
