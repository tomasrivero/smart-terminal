type Key = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'getModifierState'>;

/**
 * Off macOS the app's shortcuts are Ctrl+Shift, Ctrl+Alt, Ctrl+Tab and Alt+digit (electron/menu.js).
 * True when the key is one of those, so the terminal leaves it to the menu instead of swallowing it.
 */
export function keyBelongsToApp(event: Key): boolean {
  // On Windows AltGr arrives as Ctrl+Alt: with a Spanish or German layout it types @ # [ ] { } \ |, which belong to the shell.
  const altGr = event.getModifierState('AltGraph') || (event.key.length === 1 && !/[a-z0-9]/i.test(event.key));
  return (
    (event.ctrlKey && event.shiftKey && !event.key.startsWith('Arrow')) ||
    (event.ctrlKey && event.altKey && !altGr) ||
    (event.ctrlKey && event.key === 'Tab') ||
    (event.altKey && !event.ctrlKey && /^[1-9]$/.test(event.key))
  );
}
