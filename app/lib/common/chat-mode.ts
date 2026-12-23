export const CHAT_MODES = ['discuss', 'build', 'interview'] as const;
export type ChatMode = (typeof CHAT_MODES)[number];
