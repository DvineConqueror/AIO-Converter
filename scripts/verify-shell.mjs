import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const profile = await mkdtemp(join(tmpdir(), 'aio-shell-check-'));
const output = resolve('output/playwright');
await mkdir(output, { recursive: true });
const packaged = process.env.AIO_PACKAGED_EXE;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({
  executablePath: resolve(packaged ?? 'node_modules/electron/dist/electron.exe'),
  args: [...(packaged ? [] : [resolve('.')]), `--user-data-dir=${profile}`],
  env,
});
try {
  const page = await app.firstWindow();
  const window = await app.browserWindow(page);
  await page.waitForFunction(() => document.querySelector('#app-version')?.textContent);
  const nav = name => page.getByRole('navigation', { name: 'Application' }).getByRole('button', { name, exact: true });
  const theme = mode => page.getByRole('button', { name: `Switch to ${mode} mode`, exact: true });
  const expectMode = async (mode, scheme = mode) => {
    await page.waitForFunction(({ mode, scheme }) => {
      const root = document.documentElement;
      return root.dataset.aioTheme === mode && getComputedStyle(root).colorScheme === scheme;
    }, { mode, scheme });
    await theme(scheme === 'dark' ? 'light' : 'dark').waitFor();
  };
  const overflow = () => page.evaluate(() => {
    const content = document.querySelector('#content');
    return {
      page: Math.max(0, document.documentElement.scrollWidth - innerWidth),
      content: Math.max(0, content.scrollWidth - content.clientWidth),
      bottom: Math.max(0, document.querySelector('main').getBoundingClientRect().bottom - innerHeight - 1),
    };
  });

  const iconOffsets = await page.locator('.sidebar .nav-item').evaluateAll(rows => rows.map(row =>
    [row.querySelector('svg').getBoundingClientRect().left, row.children[1].getBoundingClientRect().left]));
  assert.ok(iconOffsets.every(([icon, label]) => icon === iconOffsets[0][0] && label === iconOffsets[0][1] && label > icon));
  assert.equal(await nav('Convert files').getAttribute('aria-current'), 'page');
  assert.deepEqual(await overflow(), { page: 0, content: 0, bottom: 0 });

  await page.emulateMedia({ colorScheme: 'light' });
  await theme('dark').focus();
  await page.keyboard.press('Space');
  await expectMode('dark');
  assert.ok(await theme('light').evaluate(el => el === document.activeElement));
  await nav('Download links').click();
  await page.locator('#download-form').waitFor();
  assert.equal(await page.locator('#download-form').evaluate(el => getComputedStyle(el).colorScheme), 'dark');

  await theme('light').click();
  await expectMode('light');
  await page.reload();
  await expectMode('light');
  await nav('Settings').click();
  const system = page.getByRole('button', { name: 'System', exact: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await system.focus();
  await page.keyboard.press('Enter');
  await expectMode('system', 'dark');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-theme-choice') === 'system');
  await nav('Download links').click();
  await page.locator('#download-form').waitFor();
  await expectMode('system', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expectMode('system', 'light');

  await window.evaluate(w => w.setSize(500, 520));
  await page.waitForFunction(() => innerWidth <= 500);
  for (const name of ['Download links', 'Supported formats', 'Settings', 'Convert files']) {
    await nav(name).click();
    assert.equal(await nav(name).getAttribute('aria-current'), 'page');
    assert.deepEqual(await overflow(), { page: 0, content: 0, bottom: 0 }, `${name} overflows the compact window`);
  }

  const sample = join(profile, 'very-long-conversion-queue-fixture-name-for-the-compact-window.wav');
  const pcm = Buffer.alloc(46);
  pcm.write('RIFF'); pcm.writeUInt32LE(38, 4); pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(8000, 24); pcm.writeUInt32LE(16000, 28);
  pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(2, 40);
  await writeFile(sample, pcm);
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, sample);
  await page.getByRole('button', { name: 'Add files', exact: true }).click();
  const row = page.locator('.file-row');
  await row.waitFor();
  assert.deepEqual(await overflow(), { page: 0, content: 0, bottom: 0 }, 'The populated queue overflows the compact window');
  const file = row.getByRole('button', { name: /Settings for/ });
  await file.click();
  assert.ok(await page.getByRole('complementary', { name: 'Conversion settings' }).isVisible());
  await page.keyboard.press('Escape');
  for (const [mode, name] of [['dark', 'shell-compact-dark.png'], ['light', 'shell-compact-light.png']]) {
    await theme(mode).click();
    await expectMode(mode);
    await page.screenshot({ path: join(output, name), animations: 'disabled' });
  }
  console.log('Sidebar columns, compact navigation, populated queue, theme persistence, System updates, and Astryx theme verified.');
} finally {
  await app.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
