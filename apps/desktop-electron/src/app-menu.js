// The native application menu, as a pure function of the platform.
//
// macOS puts the app-level actions (About, Settings, Check for Updates, the
// instance switch, Quit) in the app menu that only macOS has (`label:
// app.name` + its roles). Windows and Linux have no app menu, so they get the
// same actions as a first "Kortix" menu: on Windows it opens from the title
// bar's menu button and from Alt (main.js), on Linux from the menu bar.
//
// Split out of main.js so a test can assert every platform's shape without
// the Electron runtime.

const { createTranslator } = require('./i18n');

/**
 * @param {{
 *   platform: NodeJS.Platform,
 *   appName: string,
 *   locale?: 'en' | 'zh',
 *   shortcuts: { back: string, forward: string, home: string },
 *   frontendMenu: object,
 *   quickEntry: {
 *     accelerator: string | null,
 *     registered: boolean | null,
 *     choices: { accelerator: string, label: string }[],
 *   },
 *   on: {
 *     command: (command: string) => void,
 *     about: () => void,
 *     checkForUpdates: () => void,
 *     showQuickEntry: () => void,
 *     chooseQuickEntryShortcut: (accelerator: string | null) => void,
 *     closeWindow: () => void,
 *     back: () => void,
 *     forward: () => void,
 *     home: () => void,
 *     copyUrl: () => void,
 *   },
 * }} opts
 * @returns {object[]} an Electron menu template
 */
function buildAppMenuTemplate({ platform, appName, locale = 'en', shortcuts, frontendMenu, quickEntry, on }) {
  const isMac = platform === 'darwin';
  const isZh = locale === 'zh';
  const t = createTranslator(locale);

  const settings = {
    id: 'kx-app-settings',
    label: t('menu.app.settings'),
    accelerator: 'CommandOrControl+,',
    click: () => on.command('open-settings'),
  };
  const checkForUpdates = {
    id: 'kx-app-check-updates',
    label: t('menu.app.checkUpdates'),
    click: () => on.checkForUpdates(),
  };

  const appMenu = isMac
    ? {
        label: appName,
        submenu: [
          { role: 'about', ...(isZh ? { label: t('menu.app.about', { appName }) } : {}) },
          settings,
          checkForUpdates,
          { type: 'separator' },
          frontendMenu,
          { type: 'separator' },
          { role: 'services', ...(isZh ? { label: t('menu.mac.services') } : {}) },
          { type: 'separator' },
          { role: 'hide', ...(isZh ? { label: t('menu.mac.hide', { appName }) } : {}) },
          { role: 'hideOthers', ...(isZh ? { label: t('menu.mac.hideOthers') } : {}) },
          { role: 'unhide', ...(isZh ? { label: t('menu.mac.showAll') } : {}) },
          { type: 'separator' },
          { role: 'quit', ...(isZh ? { label: t('menu.app.quit', { appName }) } : {}) },
        ],
      }
    : {
        id: 'kx-app-menu',
        label: appName,
        submenu: [
          { id: 'kx-app-about', label: t('menu.app.about', { appName }), click: () => on.about() },
          { type: 'separator' },
          settings,
          checkForUpdates,
          { type: 'separator' },
          frontendMenu,
          { type: 'separator' },
          { id: 'kx-app-quit', role: 'quit', label: t('menu.app.quit', { appName }), accelerator: 'Control+Q' },
        ],
      };

  return [
    appMenu,
    {
      label: t('menu.file'),
      submenu: [
        {
          id: 'kx-file-new-session',
          label: t('menu.file.newSession'),
          accelerator: 'CommandOrControl+N',
          enabled: false,
          click: () => on.command('new-session'),
        },
        {
          // Tab items are native accelerators: an artifact or App frame holds
          // focus, and a keystroke there never reaches the page's handlers.
          id: 'kx-file-new-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: t('menu.file.newTab'),
          accelerator: 'CommandOrControl+T',
          click: () => on.command('new-tab'),
        },
        {
          id: 'kx-file-reopen-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: t('menu.file.reopenTab'),
          accelerator: 'CommandOrControl+Shift+T',
          click: () => on.command('reopen-tab'),
        },
        {
          // The accelerator is the global shortcut; the menu only displays it.
          id: 'kx-file-quick-entry',
          label: t('menu.file.openQuickEntry'),
          ...(quickEntry.accelerator ? { accelerator: quickEntry.accelerator, registerAccelerator: false } : {}),
          click: () => on.showQuickEntry(),
        },
        {
          label: t('menu.file.quickEntryShortcut'),
          submenu: [
            ...quickEntry.choices.map(({ accelerator, label }) => ({
              type: 'radio',
              label:
                accelerator === quickEntry.accelerator && quickEntry.registered === false
                  ? t('menu.file.quickEntryShortcutInUse', { label })
                  : label,
              checked: accelerator === quickEntry.accelerator,
              click: () => on.chooseQuickEntryShortcut(accelerator),
            })),
            {
              type: 'radio',
              label: t('menu.file.quickEntryOff'),
              checked: quickEntry.accelerator === null,
              click: () => on.chooseQuickEntryShortcut(null),
            },
          ],
        },
        { type: 'separator' },
        {
          id: 'kx-file-close-tab',
          label: t('menu.file.closeTab'),
          accelerator: 'CommandOrControl+W',
          enabled: false,
          click: () => on.command('close-tab'),
        },
        {
          id: 'kx-file-close-window',
          label: t('menu.file.closeWindow'),
          accelerator: 'CommandOrControl+Shift+W',
          click: () => on.closeWindow(),
        },
      ],
    },
    { role: 'editMenu', ...(isZh ? { label: t('menu.edit') } : {}) },
    {
      label: t('menu.view'),
      submenu: [
        { role: 'reload', ...(isZh ? { label: t('menu.view.reload') } : {}) },
        { role: 'forceReload', ...(isZh ? { label: t('menu.view.forceReload') } : {}) },
        { role: 'toggleDevTools', ...(isZh ? { label: t('menu.view.toggleDevTools') } : {}) },
        { type: 'separator' },
        {
          id: 'kx-view-actual-size',
          label: t('menu.view.actualSize'),
          accelerator: 'CommandOrControl+0',
          click: () => on.command('zoom-reset'),
        },
        {
          id: 'kx-view-zoom-in',
          label: t('menu.view.zoomIn'),
          accelerator: 'CommandOrControl+Plus',
          click: () => on.command('zoom-in'),
        },
        {
          id: 'kx-view-zoom-out',
          label: t('menu.view.zoomOut'),
          accelerator: 'CommandOrControl+-',
          click: () => on.command('zoom-out'),
        },
        { type: 'separator' },
        { role: 'togglefullscreen', ...(isZh ? { label: t('menu.view.toggleFullscreen') } : {}) },
      ],
    },
    {
      // Browser-standard history, so no page can strand the user. The
      // accelerators are native menu accelerators, so they work on any page,
      // including one the web app did not render.
      label: t('menu.go'),
      submenu: [
        { id: 'kx-go-back', label: t('menu.go.back'), accelerator: shortcuts.back, click: () => on.back() },
        {
          id: 'kx-go-forward',
          label: t('menu.go.forward'),
          accelerator: shortcuts.forward,
          enabled: false,
          click: () => on.forward(),
        },
        { type: 'separator' },
        { id: 'kx-go-home', label: t('menu.go.home'), accelerator: shortcuts.home, click: () => on.home() },
        { type: 'separator' },
        {
          // The shell has no address bar, so a session link is otherwise
          // unshareable. Enabled state follows refreshNavigationMenu (main.js).
          id: 'kx-go-copy-url',
          label: t('menu.go.copyUrl'),
          accelerator: 'CommandOrControl+L',
          enabled: false,
          click: () => on.copyUrl(),
        },
        { type: 'separator' },
        {
          id: 'kx-go-next-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: t('menu.go.nextTab'),
          accelerator: 'Control+Tab',
          click: () => on.command('next-tab'),
        },
        {
          id: 'kx-go-prev-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: t('menu.go.prevTab'),
          accelerator: 'Control+Shift+Tab',
          click: () => on.command('prev-tab'),
        },
        // Mod+1…9 picks a tab (9 = the last), as in a browser. Hidden: nine
        // rows would crowd the menu, and the keys are the convention.
        ...Array.from({ length: 9 }, (_, index) => ({
          id: `kx-go-tab-${index + 1}`,
          // Electron rejects an item with no label, role or type (hidden or not).
          label: index === 8 ? t('menu.go.showLastTab') : t('menu.go.showTab', { n: index + 1 }),
          accelerator: `CommandOrControl+${index + 1}`,
          enabled: false,
          visible: false,
          acceleratorWorksWhenHidden: true,
          click: () => on.command(`select-tab-${index + 1}`),
        })),
      ],
    },
    { role: 'windowMenu', ...(isZh ? { label: t('menu.window') } : {}) },
  ];
}

module.exports = { buildAppMenuTemplate };
