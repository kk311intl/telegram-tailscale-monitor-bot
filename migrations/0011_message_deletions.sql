-- Menus and the commands that opened them are deleted from the chat once delete_at has passed.
CREATE TABLE IF NOT EXISTS message_deletions (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  delete_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) WITHOUT ROWID;

-- Hand over the single menu tracked by the previous version.
INSERT OR IGNORE INTO message_deletions(chat_id, message_id, delete_at)
SELECT CAST(substr(token, 1, instr(token, ':') - 1) AS INTEGER),
  CAST(substr(token, instr(token, ':') + 1) AS INTEGER), unixepoch() + 600
FROM runtime_state WHERE key = 'menu' AND instr(token, ':') > 1;
DELETE FROM runtime_state WHERE key = 'menu';
