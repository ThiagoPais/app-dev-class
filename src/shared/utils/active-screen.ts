/** The chat or forum topic currently on screen, so a push for it can be hidden (no banner). */
export type ActiveScreen = { type: 'chat'; chatId: string } | { type: 'forum'; topicId: string } | null;

let activeScreen: ActiveScreen = null;

export function setActiveScreen(screen: ActiveScreen): void {
  activeScreen = screen;
}

export function getActiveScreen(): ActiveScreen {
  return activeScreen;
}
