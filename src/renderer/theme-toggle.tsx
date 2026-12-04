import { createRoot, type Root } from 'react-dom/client';
import { Button } from '@astryxdesign/core/Button';
import { Theme } from '@astryxdesign/core/theme';
import { defaultThemeSlug, themes } from '../astryx-themes';
import type { Preferences } from '../shared/types';

let root: Root | undefined;

export function renderThemeToggle(
  container: HTMLElement,
  preference: Preferences['theme'],
  systemDark: boolean,
  changeTheme: (mode: 'light' | 'dark') => void
) {
  const dark = preference === 'dark' || (preference === 'system' && systemDark);
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  const icon = <svg viewBox="0 0 24 24" width="1.25em" height="1.25em" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {dark
      ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1" /></>
      : <path d="M20 14A9 9 0 0 1 10 4a9 9 0 1 0 10 10Z" />}
  </svg>;

  root ??= createRoot(container);
  root.render(
    <Theme theme={themes[defaultThemeSlug]} mode={preference}>
      <Button isIconOnly variant="ghost" label={label} tooltip={label} icon={icon}
        onClick={() => changeTheme(dark ? 'light' : 'dark')} />
    </Theme>
  );
}
