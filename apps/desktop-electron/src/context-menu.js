// The right-click menu for the app's web content: the menu every browser and
// native text field has. Without a `context-menu` handler Chromium shows
// nothing, so a right-click in the composer, the chat or on a link did nothing
// (KRTX-2555). A page that draws its own menu calls `preventDefault` on the
// DOM `contextmenu` event, and then Chromium sends this handler nothing.

const { createTranslator, getLocale } = require('./i18n');

const MAX_SUGGESTIONS = 5;

/** Only a web or mail link goes to the system browser. */
function openableLink(url) {
  return /^(https?|mailto):/i.test(url);
}

/**
 * The menu for one right-click, from Electron's `context-menu` params, in the
 * order a browser shows it: spelling, link, image, then the edit menu (or
 * Copy for selected text). `actions` runs what an Electron role cannot.
 * Empty when there is nothing to offer, such as a plain area of the page.
 */
function contextMenuTemplate(params, actions, locale = 'en') {
  const isZh = locale === 'zh';
  const t = createTranslator(locale);
  const roleItem = (role, enabled, key) => ({ role, enabled, ...(isZh ? { label: t(key) } : {}) });
  const flags = params.editFlags ?? {};
  const sections = [];
  if (params.misspelledWord) {
    const suggestions = (params.dictionarySuggestions ?? []).slice(0, MAX_SUGGESTIONS);
    sections.push([
      ...(suggestions.length
        ? suggestions.map((word) => ({ label: word, click: () => actions.replaceMisspelling(word) }))
        : [{ label: t('contextMenu.noGuesses'), enabled: false }]),
      { label: t('contextMenu.addToDictionary'), click: () => actions.addToDictionary(params.misspelledWord) },
    ]);
  }
  if (params.linkURL) {
    sections.push([
      ...(openableLink(params.linkURL)
        ? [{ label: t('contextMenu.openLink'), click: () => actions.openExternal(params.linkURL) }]
        : []),
      { label: t('contextMenu.copyLink'), click: () => actions.copyText(params.linkURL) },
    ]);
  }
  if (params.mediaType === 'image' && params.srcURL) {
    sections.push([
      { label: t('contextMenu.copyImage'), click: () => actions.copyImageAt(params.x, params.y) },
      { label: t('contextMenu.copyImageAddress'), click: () => actions.copyText(params.srcURL) },
    ]);
  }
  if (params.isEditable) {
    sections.push(
      [
        roleItem('undo', Boolean(flags.canUndo), 'contextMenu.undo'),
        roleItem('redo', Boolean(flags.canRedo), 'contextMenu.redo'),
      ],
      [
        roleItem('cut', Boolean(flags.canCut), 'contextMenu.cut'),
        roleItem('copy', Boolean(flags.canCopy), 'contextMenu.copy'),
        roleItem('paste', Boolean(flags.canPaste), 'contextMenu.paste'),
        roleItem('pasteAndMatchStyle', Boolean(flags.canPaste), 'contextMenu.pasteAndMatchStyle'),
      ],
      [roleItem('selectAll', Boolean(flags.canSelectAll), 'contextMenu.selectAll')],
    );
  } else if (params.selectionText?.trim()) {
    sections.push([roleItem('copy', Boolean(flags.canCopy), 'contextMenu.copy')]);
  }
  return sections.flatMap((section, index) => (index === 0 ? section : [{ type: 'separator' }, ...section]));
}

/** Show `contextMenuTemplate` on every right-click in `webContents`. */
function attachContextMenu(webContents, { Menu, shell, clipboard, getWindow, locale }) {
  webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(
      params,
      {
        replaceMisspelling: (word) => webContents.replaceMisspelling(word),
        addToDictionary: (word) => webContents.session.addWordToSpellCheckerDictionary(word),
        openExternal: (url) => shell.openExternal(url),
        copyText: (text) => clipboard.writeText(text),
        copyImageAt: (x, y) => webContents.copyImageAt(x, y),
      },
      typeof locale === 'function' ? locale() : locale ?? getLocale(),
    );
    if (template.length === 0) return;
    Menu.buildFromTemplate(template).popup({ window: getWindow() ?? undefined });
  });
}

module.exports = { attachContextMenu, contextMenuTemplate };
