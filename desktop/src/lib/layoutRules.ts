// Chart-workspace sizing. A saved layout can leave the order ticket too narrow for the buy quote,
// and the ticket is the panel a trader reads before sending an order.

export const ORDER_PANEL_MIN = 340;
export const ORDER_PANEL_WIDTH = 360;

/** Width to apply to the order group, or null when the current width already fits. */
export function orderPanelWidth(current: number): number | null {
  if (!Number.isFinite(current) || current <= 0) return null;
  return current < ORDER_PANEL_MIN ? ORDER_PANEL_WIDTH : null;
}

export const SETTINGS_SECTIONS: { id: string; label: string }[] = [
  { id: 'set-accounts', label: 'Accounts' },
  { id: 'set-risk', label: 'Risk' },
  { id: 'set-ai', label: 'AI keys' },
  { id: 'set-telegram', label: 'Telegram' },
  { id: 'notify-h', label: 'Notifications' },
  { id: 'backups-h', label: 'Backups' },
  { id: 'set-rithmic', label: 'Rithmic' },
  { id: 'set-remote', label: 'Remote' },
];
