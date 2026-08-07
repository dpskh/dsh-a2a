/** `a2a` view namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'view.title': 'A2A 连接',
  'view.refresh': '刷新',
  'view.loading': '加载中…',
  'view.empty': '暂无已连接的 agent。使用 /a2a start 或 /a2a join 建立连接。',
  'view.self': '本会话',
  'view.disconnect': '断开',
  'view.leave': '离开项目',
} satisfies Record<string, string>

/** The a2a view namespace key union. */
export type A2aViewKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'view.title': 'A2A Connections',
  'view.refresh': 'Refresh',
  'view.loading': 'Loading…',
  'view.empty': 'No agents connected. Use /a2a start or /a2a join to connect.',
  'view.self': 'This session',
  'view.disconnect': 'Disconnect',
  'view.leave': 'Leave project',
} satisfies Record<A2aViewKey, string>
