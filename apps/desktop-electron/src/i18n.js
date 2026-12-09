// Zero-dependency localization for the Kortix desktop shell (Electron main + native dialogs/HTML).
// Precedence: explicit persisted preference (userData/locale.json or IPC) -> KORTIX_DEFAULT_LOCALE -> Electron app.getLocale() -> 'en'.

const fs = require('node:fs');
const path = require('node:path');

const SUPPORTED_LOCALES = ['en', 'zh'];

const MESSAGES = {
  en: {
    // App & native menus (app-menu.js)
    'menu.app.about': 'About {appName}',
    'menu.app.settings': 'Settings…',
    'menu.app.checkUpdates': 'Check for Updates…',
    'menu.app.quit': 'Quit {appName}',
    'menu.mac.services': 'Services',
    'menu.mac.hide': 'Hide {appName}',
    'menu.mac.hideOthers': 'Hide Others',
    'menu.mac.showAll': 'Show All',
    'menu.file': 'File',
    'menu.file.newSession': 'New Session',
    'menu.file.newTab': 'New Tab',
    'menu.file.reopenTab': 'Reopen Closed Tab',
    'menu.file.openQuickEntry': 'Open Quick Entry',
    'menu.file.quickEntryShortcut': 'Quick Entry Shortcut',
    'menu.file.quickEntryShortcutInUse': '{label} (in use)',
    'menu.file.quickEntryOff': 'Off',
    'menu.file.closeTab': 'Close Tab',
    'menu.file.closeWindow': 'Close Window',
    'menu.edit': 'Edit',
    'menu.view': 'View',
    'menu.view.reload': 'Reload',
    'menu.view.forceReload': 'Force Reload',
    'menu.view.toggleDevTools': 'Toggle Developer Tools',
    'menu.view.actualSize': 'Actual Size',
    'menu.view.zoomIn': 'Zoom In',
    'menu.view.zoomOut': 'Zoom Out',
    'menu.view.toggleFullscreen': 'Toggle Full Screen',
    'menu.go': 'Go',
    'menu.go.back': 'Back',
    'menu.go.forward': 'Forward',
    'menu.go.home': 'Home',
    'menu.go.copyUrl': 'Copy Current URL',
    'menu.go.nextTab': 'Show Next Tab',
    'menu.go.prevTab': 'Show Previous Tab',
    'menu.go.showTab': 'Show Tab {n}',
    'menu.go.showLastTab': 'Show Last Tab',
    'menu.window': 'Window',

    // Frontend URL menu (frontend-menu.js)
    'frontendMenu.devLabel': 'Frontend URL',
    'frontendMenu.prodLabel': 'Change Kortix Instance…',
    'frontendMenu.presetProd': 'Production (kortix.com)',
    'frontendMenu.presetDev': 'Dev (dev.kortix.com)',
    'frontendMenu.presetLocal': 'Local (localhost:3000)',
    'frontendMenu.customUrl': 'Custom URL…',
    'frontendMenu.resetDefault': 'Reset to Default',
    'frontendMenu.forgetPassword': 'Forget Saved Environment Password',

    // Context menu (context-menu.js)
    'contextMenu.noGuesses': 'No Guesses Found',
    'contextMenu.addToDictionary': 'Add to Dictionary',
    'contextMenu.openLink': 'Open Link in Browser',
    'contextMenu.copyLink': 'Copy Link',
    'contextMenu.copyImage': 'Copy Image',
    'contextMenu.copyImageAddress': 'Copy Image Address',
    'contextMenu.undo': 'Undo',
    'contextMenu.redo': 'Redo',
    'contextMenu.cut': 'Cut',
    'contextMenu.copy': 'Copy',
    'contextMenu.paste': 'Paste',
    'contextMenu.pasteAndMatchStyle': 'Paste and Match Style',
    'contextMenu.selectAll': 'Select All',

    // Computer & tray (computer.js & computer-tray.js)
    'computer.capability.files': 'files',
    'computer.capability.shell': 'the shell',
    'computer.capability.desktop': 'the screen and keyboard',
    'computer.capability.default': 'this computer',
    'computer.accessPrompt.title': 'Allow Kortix to use {machineName}?',
    'computer.accessPrompt.detail':
      'An agent wants to use {capability}. Allowing lets any Kortix agent that can reach this computer use its files, the shell, and the screen and keyboard until the time runs out. You can revoke access at any time from the menu bar.',
    'computer.accessPrompt.allow24h': 'Allow for 24 hours',
    'computer.accessPrompt.allow1h': 'Allow for 1 hour',
    'computer.accessPrompt.deny': 'Deny',
    'computer.widenPrompt.always': 'every agent call without asking you first',
    'computer.widenPrompt.forHours': 'every agent call for the next {count} hour without asking you first',
    'computer.widenPrompt.forHoursPlural': 'every agent call for the next {count} hours without asking you first',
    'computer.widenPrompt.forMinutes': 'every agent call for the next {count} minutes without asking you first',
    'computer.widenPrompt.detail':
      'Someone signed in to Kortix as you asked to allow {what}: files, the shell, and the screen and keyboard. Allow it only if that was you. You can revoke access at any time from the menu bar.',
    'computer.widenPrompt.allow': 'Allow',
    'computer.widenPrompt.cancel': 'Cancel',
    'computer.status.notConnected': 'Computer not connected',
    'computer.status.paused': 'Computer access paused',
    'computer.status.connected': 'Computer connected',
    'computer.status.serviceStopped': 'Computer service stopped',
    'computer.status.connecting': 'Computer connecting…',
    'computer.status.rejected': 'Computer needs to reconnect',
    'computer.status.standby': 'Computer in use by another Kortix app or terminal',
    'computer.status.offline': 'Computer offline',
    'computer.tray.open': 'Open Kortix',
    'computer.tray.access': 'Access',
    'computer.tray.modeAsk': 'Ask each time',
    'computer.tray.modeAlways': 'Always allowed',
    'computer.tray.modeOff': 'Off',
    'computer.tray.allowedUntil': 'Allowed until {time}',
    'computer.tray.revoke': 'Revoke now',
    'computer.tray.keepAwake': 'Keep this computer awake while plugged in',
    'computer.tray.keepAwakeWinUnavailable': 'Keep awake: not available on Windows yet',
    'computer.tray.pause': 'Pause computer access',
    'computer.tray.resume': 'Resume computer access',
    'computer.tray.logs': 'Show logs',
    'computer.tray.openAtLogin': 'Open at login',
    'computer.tray.disconnect': 'Disconnect this computer…',
    'computer.tray.quitConnected': 'Quit Kortix (your computer stays connected)',
    'computer.tray.quit': 'Quit Kortix',
    'computer.backend.missing': 'The Kortix instance does not publish its backend URL.',
    'computer.backend.invalid': 'The Kortix instance publishes an invalid backend URL.',
    'computer.backend.credentials': 'The backend URL must not carry credentials, a query, or a fragment.',
    'computer.backend.https': 'The backend URL must use https (http only on localhost).',
    'computer.backend.mismatch': 'apiUrl is not the backend of this Kortix instance ({backendUrl})',
    'computer.tray.errorMissingCli': 'The computer agent is missing from this build ({missing}).',
    'computer.tray.errorCouldNotReach': 'Could not reach {appOrigin}: {error}',
    'computer.tray.errorNoBackend': 'The Kortix instance did not report its backend.',
    'computer.tray.errorAccessFailed': 'The access change failed.',
    'computer.tray.errorOpenLogs': 'Could not open the logs: {error}',
    'computer.tray.failureTitle': 'Kortix could not {what}',
    'computer.tray.actionPause': 'pause computer access',
    'computer.tray.actionResume': 'resume computer access',
    'computer.tray.actionDisconnect': 'disconnect this computer',
    'computer.tray.unknownError': 'Unknown error',
    'computer.tray.disconnectBtn': 'Disconnect',
    'computer.tray.cancelBtn': 'Cancel',
    'computer.tray.disconnectTitle': 'Disconnect this computer?',
    'computer.tray.disconnectDetail':
      'Kortix removes this computer from your account and agents lose access to it. Connect it again at any time.',
    'computer.tray.unpairedPartialTitle': 'Removed here, not yet in Kortix',
    'computer.tray.unpairedPartialDetail':
      'Kortix could not be reached, so the computer still appears in your account. Remove it from Customize → Connectors → Computer.',
    'computer.tray.approvalTitle': 'Connect this computer',
    'computer.tray.moveToApps': 'Move Kortix to the Applications folder, then connect again.',
    'computer.tray.signOutFailed': 'The agent could not sign out.',
    'computer.tray.serviceInstallFailed': 'The background service could not be installed.',

    // Auto-updater (updater.js)
    'updater.checking': 'Checking for updates…',
    'updater.downloading': 'Downloading update…',
    'updater.downloadingPct': 'Downloading update… {pct}%',
    'updater.restartNow': 'Restart now',
    'updater.later': 'Later',
    'updater.readyTitle': 'Update ready',
    'updater.readyMessageVersion': 'Kortix {version} is ready to install.',
    'updater.readyMessageGeneric': 'A Kortix update is ready to install.',
    'updater.readyDetail':
      'Restart Kortix to finish updating. It only takes a moment — your work lives on the web, so nothing is lost.',
    'updater.ok': 'OK',
    'updater.upToDateTitle': 'You’re up to date',
    'updater.upToDateMessage': 'Kortix {version} is the latest version.',
    'updater.failedTitle': 'Update check failed',
    'updater.failedMessage': 'Couldn’t check for updates.',
    'updater.failedDetailFallback': 'Please try again later.',
    'updater.updatesTitle': 'Updates',
    'updater.unsupportedChannel': 'This build doesn’t use the automatic update channel.',
    'updater.unsupportedUnpackaged': 'Automatic updates are only available in the installed app.',

    // Main process dialogs (main.js)
    'main.unload.leave': 'Leave',
    'main.unload.stay': 'Stay',
    'main.unload.message': 'Leave this page?',
    'main.unload.detail': 'You have unsaved changes. Leaving will discard them.',
    'main.rendererGone.reload': 'Reload',
    'main.rendererGone.goHome': 'Go Home',
    'main.rendererGone.message': 'Kortix stopped unexpectedly',
    'main.rendererGone.detail': 'Reload to return to this page, or go home to your latest workspace.',
    'main.basicAuth.forgot': 'Forgot the saved environment password for {host}.',
    'main.basicAuth.noneSaved': 'No environment password is saved for {host}.',
    'main.basicAuth.forgotDetail': 'The next time this host asks, the sign-in dialog opens again.',
    'main.basicAuth.windowTitle': 'Sign in',
    'main.basicAuth.proxyCancelled': 'Proxy sign-in for {host} was cancelled. Try again to reconnect.',
    'main.about.title': 'About {appName}',
    'main.about.detail': 'Version {version}\nElectron {electron} · Chromium {chrome}',
    'main.about.ok': 'OK',
    'main.quickEntry.shortcutInUseMessage': 'Could not use {shortcut} for Quick Entry.',
    'main.quickEntry.shortcutInUseDetail':
      'Another app uses it. Choose another shortcut in File ▸ Quick Entry Shortcut.',
    'main.switchServer.switch': 'Switch',
    'main.switchServer.cancel': 'Cancel',
    'main.switchServer.message': 'Switch Kortix to another server?',
    'main.switchServer.detail': 'The app will load and trust {origin}.',
    'main.switchServer.cancelledError': 'Switching the server was cancelled.',
    'main.switchServer.saveError': 'Kortix could not save the URL: {error}',

    // Basic auth (basic-auth.js & basic-auth.html)
    'basicAuth.rejected': '{host} rejected the username or password.',
    'basicAuth.title': 'Sign in',
    'basicAuth.headingPrefix': 'Sign in to ',
    'basicAuth.realmPrefix': 'The site says: "{realm}"',
    'basicAuth.realmFallback': 'This site requires a username and password.',
    'basicAuth.username': 'Username',
    'basicAuth.password': 'Password',
    'basicAuth.remember': 'Remember on this device',
    'basicAuth.rememberUnavailable': 'Remember (unavailable: no OS keychain)',
    'basicAuth.cancel': 'Cancel',
    'basicAuth.submit': 'Sign In',

    // Instance chooser (instance-chooser.js, instance-rules.js, instance-chooser.html)
    'instance.urlEmpty': 'Enter the URL of your Kortix instance.',
    'instance.urlInvalid': 'This is not a valid URL.',
    'instance.urlScheme': 'The URL must start with http:// or https://.',
    'instance.urlCredentials': 'Remove the username and password from the URL.',
    'instance.defaultCloud': 'Kortix Cloud',
    'instance.defaultNeutral': 'Default',
    'instance.net.generic': '{host} did not load.',
    'instance.net.cert': 'The security certificate of {host} is not trusted.',
    'instance.net.notFound': '{host} could not be found. Check the address.',
    'instance.net.refused': '{host} refused the connection.',
    'instance.net.offline': 'This computer is offline.',
    'instance.net.timedOut': '{host} took too long to respond.',
    'instance.net.unreachable': '{host} cannot be reached from this network.',
    'instance.net.closed': '{host} closed the connection.',
    'instance.net.ssl': '{host} does not accept a secure connection. Try http:// instead.',
    'instance.net.withCode': '{host} did not load ({code}).',
    'instance.probeTimeout': '{host} did not respond within {seconds} s.',
    'instance.legend': 'Kortix instance',
    'instance.selfHostedTitle': 'Self-hosted',
    'instance.selfHostedDetail': 'A Kortix instance your team runs',
    'instance.selfHostedAria': 'Self-hosted instance URL',
    'instance.setupTitle': 'Connect to Kortix',
    'instance.setupSubtitle': 'Use Kortix Cloud, or connect to a Kortix instance your team hosts.',
    'instance.setupHint': 'You can change this later in {menuPath}.',
    'instance.changeTitle': 'Change Kortix instance',
    'instance.changeSubtitle': 'Kortix reloads on the instance you choose.',
    'instance.unreachableTitle': 'Can’t reach {host}',
    'instance.unreachableSubtitle': 'Try again, or connect to a different instance.',
    'instance.checking': 'Checking…',
    'instance.continueAnyway': 'Continue Anyway',
    'instance.tryAgain': 'Try Again',
    'instance.continue': 'Continue',
    'instance.quit': 'Quit',
    'instance.cancel': 'Cancel',
    'instance.saveError': 'Kortix could not save the URL: {error}',

    // Quick Entry (quick-entry.js, quick-entry-rules.js, quick-entry.html)
    'quickEntry.windowTitle': 'Quick Entry',
    'quickEntry.recentSessions': 'Recent sessions',
    'quickEntry.screenRecordingNotice': 'Allow Kortix under Screen Recording, then quit and reopen Kortix.',
    'quickEntry.openSettings': 'Open Settings',
    'quickEntry.untitledSession': 'Untitled session',
    'quickEntry.newSession': 'New session',
    'quickEntry.status.running': 'Running',
    'quickEntry.status.needs-you': 'Needs you',
    'quickEntry.status.starting': 'Starting',
    'quickEntry.status.done': 'Done',
    'quickEntry.status.stopped': 'Stopped',
    'quickEntry.status.failed': 'Failed',
    'quickEntry.status.legacy': 'Stopped',
    'quickEntry.time.justNow': 'just now',
    'quickEntry.time.minAgo': '{n} min ago',
    'quickEntry.time.hoursAgo': '{n} h ago',
    'quickEntry.time.yesterday': 'Yesterday',
    'quickEntry.promptPlaceholder': 'Describe a task to start a session…',
    'quickEntry.promptAria': 'Prompt',
    'quickEntry.attachFiles': 'Attach files',
    'quickEntry.takeScreenshot': 'Take a screenshot',
    'quickEntry.startSession': 'Start session',
    'quickEntry.send': 'Send',
    'quickEntry.sendToSession': 'Send to {title}',
    'quickEntry.newSessionInTarget': 'New session in {name}',
    'quickEntry.chooseSessionSuffix': '{title}. Choose a session',
    'quickEntry.agentLabel': 'Agent: {name}',
    'quickEntry.removeAttachment': 'Remove {name}',

    // Splash (splash.html)
    'splash.loading': 'Loading',
  },

  zh: {
    // App & native menus (app-menu.js)
    'menu.app.about': '关于 {appName}',
    'menu.app.settings': '设置…',
    'menu.app.checkUpdates': '检查更新…',
    'menu.app.quit': '退出 {appName}',
    'menu.mac.services': '服务',
    'menu.mac.hide': '隐藏 {appName}',
    'menu.mac.hideOthers': '隐藏其他',
    'menu.mac.showAll': '全部显示',
    'menu.file': '文件',
    'menu.file.newSession': '新建会话',
    'menu.file.newTab': '新建标签页',
    'menu.file.reopenTab': '重新打开关闭的标签页',
    'menu.file.openQuickEntry': '打开快速输入',
    'menu.file.quickEntryShortcut': '快速输入快捷键',
    'menu.file.quickEntryShortcutInUse': '{label}（已被占用）',
    'menu.file.quickEntryOff': '关闭',
    'menu.file.closeTab': '关闭标签页',
    'menu.file.closeWindow': '关闭窗口',
    'menu.edit': '编辑',
    'menu.view': '视图',
    'menu.view.reload': '重新加载',
    'menu.view.forceReload': '强制重新加载',
    'menu.view.toggleDevTools': '切换开发者工具',
    'menu.view.actualSize': '实际大小',
    'menu.view.zoomIn': '放大',
    'menu.view.zoomOut': '缩小',
    'menu.view.toggleFullscreen': '切换全屏',
    'menu.go': '前往',
    'menu.go.back': '后退',
    'menu.go.forward': '前进',
    'menu.go.home': '首页',
    'menu.go.copyUrl': '复制当前链接',
    'menu.go.nextTab': '显示下一个标签页',
    'menu.go.prevTab': '显示上一个标签页',
    'menu.go.showTab': '显示标签页 {n}',
    'menu.go.showLastTab': '显示最后一个标签页',
    'menu.window': '窗口',

    // Frontend URL menu (frontend-menu.js)
    'frontendMenu.devLabel': '前端 URL',
    'frontendMenu.prodLabel': '更改 Kortix 实例…',
    'frontendMenu.presetProd': '生产环境 (kortix.com)',
    'frontendMenu.presetDev': '开发环境 (dev.kortix.com)',
    'frontendMenu.presetLocal': '本地环境 (localhost:3000)',
    'frontendMenu.customUrl': '自定义 URL…',
    'frontendMenu.resetDefault': '恢复默认',
    'frontendMenu.forgetPassword': '清除已保存的环境密码',

    // Context menu (context-menu.js)
    'contextMenu.noGuesses': '未找到拼写建议',
    'contextMenu.addToDictionary': '添加到词典',
    'contextMenu.openLink': '在浏览器中打开链接',
    'contextMenu.copyLink': '复制链接',
    'contextMenu.copyImage': '复制图片',
    'contextMenu.copyImageAddress': '复制图片地址',
    'contextMenu.undo': '撤销',
    'contextMenu.redo': '重做',
    'contextMenu.cut': '剪切',
    'contextMenu.copy': '复制',
    'contextMenu.paste': '粘贴',
    'contextMenu.pasteAndMatchStyle': '粘贴并匹配样式',
    'contextMenu.selectAll': '全选',

    // Computer & tray (computer.js & computer-tray.js)
    'computer.capability.files': '文件',
    'computer.capability.shell': '终端 Shell',
    'computer.capability.desktop': '屏幕与键盘',
    'computer.capability.default': '此电脑',
    'computer.accessPrompt.title': '允许 Kortix 使用 {machineName} 吗？',
    'computer.accessPrompt.detail':
      '智能体请求使用{capability}。允许后，任何可访问此电脑的 Kortix 智能体都可在授权到期前使用其文件、终端 Shell 以及屏幕与键盘。您可以随时在菜单栏中撤销访问权限。',
    'computer.accessPrompt.allow24h': '允许 24 小时',
    'computer.accessPrompt.allow1h': '允许 1 小时',
    'computer.accessPrompt.deny': '拒绝',
    'computer.widenPrompt.always': '每次智能体调用（无需再次询问）',
    'computer.widenPrompt.forHours': '未来 {count} 小时内的每次智能体调用（无需再次询问）',
    'computer.widenPrompt.forHoursPlural': '未来 {count} 小时内的每次智能体调用（无需再次询问）',
    'computer.widenPrompt.forMinutes': '未来 {count} 分钟内的每次智能体调用（无需再次询问）',
    'computer.widenPrompt.detail':
      '有人以您的身份登录 Kortix 并请求允许{what}：包括文件、终端 Shell 以及屏幕与键盘。仅在确系您本人操作时点击允许。您可随时在菜单栏中撤销访问权限。',
    'computer.widenPrompt.allow': '允许',
    'computer.widenPrompt.cancel': '取消',
    'computer.status.notConnected': '电脑未连接',
    'computer.status.paused': '电脑访问已暂停',
    'computer.status.connected': '电脑已连接',
    'computer.status.serviceStopped': '电脑服务已停止',
    'computer.status.connecting': '正在连接电脑…',
    'computer.status.rejected': '电脑需要重新连接',
    'computer.status.standby': '电脑正被另一个 Kortix 应用或终端使用',
    'computer.status.offline': '电脑离线',
    'computer.tray.open': '打开 Kortix',
    'computer.tray.access': '访问权限',
    'computer.tray.modeAsk': '每次询问',
    'computer.tray.modeAlways': '始终允许',
    'computer.tray.modeOff': '关闭',
    'computer.tray.allowedUntil': '允许至 {time}',
    'computer.tray.revoke': '立即撤销',
    'computer.tray.keepAwake': '接通电源时保持此电脑唤醒',
    'computer.tray.keepAwakeWinUnavailable': '保持唤醒：暂不支持 Windows',
    'computer.tray.pause': '暂停电脑访问',
    'computer.tray.resume': '恢复电脑访问',
    'computer.tray.logs': '查看日志',
    'computer.tray.openAtLogin': '登录时自动打开',
    'computer.tray.disconnect': '断开此电脑连接…',
    'computer.tray.quitConnected': '退出 Kortix（您的电脑将保持连接）',
    'computer.tray.quit': '退出 Kortix',
    'computer.backend.missing': '该 Kortix 实例未发布其后端 URL。',
    'computer.backend.invalid': '该 Kortix 实例发布的后端 URL 无效。',
    'computer.backend.credentials': '后端 URL 不能包含凭据、查询参数或片段。',
    'computer.backend.https': '后端 URL 必须使用 https（仅 localhost 允许 http）。',
    'computer.backend.mismatch': 'apiUrl 不是此 Kortix 实例的后端（{backendUrl}）',
    'computer.tray.errorMissingCli': '此构建缺少电脑连接服务（{missing}）。',
    'computer.tray.errorCouldNotReach': '无法连接 {appOrigin}：{error}',
    'computer.tray.errorNoBackend': 'Kortix 实例未报告其后端地址。',
    'computer.tray.errorAccessFailed': '修改访问权限失败。',
    'computer.tray.errorOpenLogs': '无法打开日志：{error}',
    'computer.tray.failureTitle': 'Kortix 无法{what}',
    'computer.tray.actionPause': '暂停电脑访问',
    'computer.tray.actionResume': '恢复电脑访问',
    'computer.tray.actionDisconnect': '断开此电脑连接',
    'computer.tray.unknownError': '未知错误',
    'computer.tray.disconnectBtn': '断开连接',
    'computer.tray.cancelBtn': '取消',
    'computer.tray.disconnectTitle': '断开此电脑的连接？',
    'computer.tray.disconnectDetail':
      'Kortix 会将此电脑从您的账号中移除，智能体将失去对它的访问权限。您可随时重新连接。',
    'computer.tray.unpairedPartialTitle': '已从本机移除，但尚未从 Kortix 移除',
    'computer.tray.unpairedPartialDetail':
      '无法连接 Kortix，因此该电脑仍显示在您的账号中。请在“自定义 → 连接器 → 电脑”中将其移除。',
    'computer.tray.approvalTitle': '连接此电脑',
    'computer.tray.moveToApps': '请先将 Kortix 移至“应用程序”文件夹，然后再重新连接。',
    'computer.tray.signOutFailed': '本地服务无法退出登录。',
    'computer.tray.serviceInstallFailed': '无法安装后台服务。',

    // Auto-updater (updater.js)
    'updater.checking': '正在检查更新…',
    'updater.downloading': '正在下载更新…',
    'updater.downloadingPct': '正在下载更新… {pct}%',
    'updater.restartNow': '立即重启',
    'updater.later': '稍后',
    'updater.readyTitle': '更新已就绪',
    'updater.readyMessageVersion': 'Kortix {version} 已准备好安装。',
    'updater.readyMessageGeneric': 'Kortix 更新已准备好安装。',
    'updater.readyDetail':
      '重启 Kortix 以完成更新。只需片刻 — 您的工作保存在云端，不会丢失任何内容。',
    'updater.ok': '好',
    'updater.upToDateTitle': '已是最新版本',
    'updater.upToDateMessage': 'Kortix {version} 已是最新版本。',
    'updater.failedTitle': '检查更新失败',
    'updater.failedMessage': '无法检查更新。',
    'updater.failedDetailFallback': '请稍后重试。',
    'updater.updatesTitle': '更新',
    'updater.unsupportedChannel': '此构建不使用自动更新渠道。',
    'updater.unsupportedUnpackaged': '自动更新仅在已安装的桌面应用中可用。',

    // Main process dialogs (main.js)
    'main.unload.leave': '离开',
    'main.unload.stay': '留下',
    'main.unload.message': '确定离开此页面？',
    'main.unload.detail': '您有未保存的更改。离开将丢弃这些更改。',
    'main.rendererGone.reload': '重新加载',
    'main.rendererGone.goHome': '返回首页',
    'main.rendererGone.message': 'Kortix 意外停止',
    'main.rendererGone.detail': '重新加载以返回当前页面，或返回您最近的工作区首页。',
    'main.basicAuth.forgot': '已清除 {host} 的已保存环境密码。',
    'main.basicAuth.noneSaved': '未保存 {host} 的环境密码。',
    'main.basicAuth.forgotDetail': '下次该主机请求验证时，将重新打开登录对话框。',
    'main.basicAuth.windowTitle': '登录',
    'main.basicAuth.proxyCancelled': '已取消 {host} 的代理登录。请重试以重新连接。',
    'main.about.title': '关于 {appName}',
    'main.about.detail': '版本 {version}\nElectron {electron} · Chromium {chrome}',
    'main.about.ok': '好',
    'main.quickEntry.shortcutInUseMessage': '无法将 {shortcut} 用作快速输入快捷键。',
    'main.quickEntry.shortcutInUseDetail':
      '该快捷键已被其他应用占用。请在“文件 ▸ 快速输入快捷键”中选择其他快捷键。',
    'main.switchServer.switch': '切换',
    'main.switchServer.cancel': '取消',
    'main.switchServer.message': '将 Kortix 切换到其他服务器？',
    'main.switchServer.detail': '应用将加载并信任 {origin}。',
    'main.switchServer.cancelledError': '已取消切换服务器。',
    'main.switchServer.saveError': 'Kortix 无法保存该 URL：{error}',

    // Basic auth (basic-auth.js & basic-auth.html)
    'basicAuth.rejected': '{host} 拒绝了该用户名或密码。',
    'basicAuth.title': '登录',
    'basicAuth.headingPrefix': '登录到 ',
    'basicAuth.realmPrefix': '网站提示：“{realm}”',
    'basicAuth.realmFallback': '此站点需要输入用户名和密码。',
    'basicAuth.username': '用户名',
    'basicAuth.password': '密码',
    'basicAuth.remember': '在此设备上记住凭据',
    'basicAuth.rememberUnavailable': '记住凭据（不可用：无系统钥匙串）',
    'basicAuth.cancel': '取消',
    'basicAuth.submit': '登录',

    // Instance chooser (instance-chooser.js, instance-rules.js, instance-chooser.html)
    'instance.urlEmpty': '请输入您的 Kortix 实例 URL。',
    'instance.urlInvalid': '这不是有效的 URL。',
    'instance.urlScheme': 'URL 必须以 http:// 或 https:// 开头。',
    'instance.urlCredentials': '请从 URL 中移除用户名和密码。',
    'instance.defaultCloud': 'Kortix 云端',
    'instance.defaultNeutral': '默认',
    'instance.net.generic': '{host} 未能加载。',
    'instance.net.cert': '{host} 的安全证书不受信任。',
    'instance.net.notFound': '找不到 {host}。请检查地址。',
    'instance.net.refused': '{host} 拒绝了连接。',
    'instance.net.offline': '此电脑已离线。',
    'instance.net.timedOut': '{host} 响应超时。',
    'instance.net.unreachable': '当前网络无法访问 {host}。',
    'instance.net.closed': '{host} 关闭了连接。',
    'instance.net.ssl': '{host} 不支持安全连接。请尝试改用 http://。',
    'instance.net.withCode': '{host} 未能加载（{code}）。',
    'instance.probeTimeout': '{host} 在 {seconds} 秒内未响应。',
    'instance.legend': 'Kortix 实例',
    'instance.selfHostedTitle': '自托管',
    'instance.selfHostedDetail': '由您的团队自行部署的 Kortix 实例',
    'instance.selfHostedAria': '自托管实例 URL',
    'instance.setupTitle': '连接到 Kortix',
    'instance.setupSubtitle': '使用 Kortix 云端，或连接到您团队自托管的 Kortix 实例。',
    'instance.setupHint': '您之后可以在“{menuPath}”中更改此设置。',
    'instance.changeTitle': '更改 Kortix 实例',
    'instance.changeSubtitle': 'Kortix 将在您选择的实例上重新加载。',
    'instance.unreachableTitle': '无法访问 {host}',
    'instance.unreachableSubtitle': '请重试，或连接到其他实例。',
    'instance.checking': '正在检查…',
    'instance.continueAnyway': '仍然继续',
    'instance.tryAgain': '重试',
    'instance.continue': '继续',
    'instance.quit': '退出',
    'instance.cancel': '取消',
    'instance.saveError': 'Kortix 无法保存该 URL：{error}',

    // Quick Entry (quick-entry.js, quick-entry-rules.js, quick-entry.html)
    'quickEntry.windowTitle': '快速输入',
    'quickEntry.recentSessions': '最近会话',
    'quickEntry.screenRecordingNotice': '请在“屏幕录制”中允许 Kortix，然后退出并重新打开 Kortix。',
    'quickEntry.openSettings': '打开设置',
    'quickEntry.untitledSession': '未命名会话',
    'quickEntry.newSession': '新会话',
    'quickEntry.status.running': '运行中',
    'quickEntry.status.needs-you': '需要您确认',
    'quickEntry.status.starting': '启动中',
    'quickEntry.status.done': '已完成',
    'quickEntry.status.stopped': '已停止',
    'quickEntry.status.failed': '失败',
    'quickEntry.status.legacy': '已停止',
    'quickEntry.time.justNow': '刚刚',
    'quickEntry.time.minAgo': '{n} 分钟前',
    'quickEntry.time.hoursAgo': '{n} 小时前',
    'quickEntry.time.yesterday': '昨天',
    'quickEntry.promptPlaceholder': '描述任务以开始新会话…',
    'quickEntry.promptAria': '提示词',
    'quickEntry.attachFiles': '添加附件',
    'quickEntry.takeScreenshot': '截取屏幕',
    'quickEntry.startSession': '开始会话',
    'quickEntry.send': '发送',
    'quickEntry.sendToSession': '发送至 {title}',
    'quickEntry.newSessionInTarget': '在 {name} 中新建会话',
    'quickEntry.chooseSessionSuffix': '{title}。选择会话',
    'quickEntry.agentLabel': '智能体：{name}',
    'quickEntry.removeAttachment': '移除 {name}',

    // Splash (splash.html)
    'splash.loading': '正在加载',
  },
};

let activeLocale = null;

function normalizeLocale(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'zh' || s.startsWith('zh-') || s.startsWith('zh_')) return 'zh';
  if (s === 'en' || s.startsWith('en-') || s.startsWith('en_')) return 'en';
  return null;
}

function resolveDesktopLocale({ explicitLocale, envLocale, systemLocale } = {}) {
  const fromExplicit = normalizeLocale(explicitLocale);
  if (fromExplicit) return fromExplicit;
  const rawEnv = envLocale !== undefined ? envLocale : process.env.KORTIX_DEFAULT_LOCALE;
  const fromEnv = normalizeLocale(rawEnv);
  if (fromEnv) return fromEnv;
  const fromSystem = normalizeLocale(systemLocale);
  if (fromSystem) return fromSystem;
  return 'en';
}

function localePath(dir) {
  return path.join(dir, 'locale.json');
}

function readLocalePreference(dir) {
  if (!dir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(localePath(dir), 'utf8'));
    return normalizeLocale(parsed?.locale);
  } catch {
    return null;
  }
}

function writeLocalePreference(dir, locale) {
  if (!dir) return;
  const file = localePath(dir);
  try {
    if (locale == null) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      return;
    }
    const normalized = normalizeLocale(locale);
    if (!normalized) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ locale: normalized }), 'utf8');
  } catch {
    /* best-effort */
  }
}

function initLocale({ dir, envLocale, systemLocale } = {}) {
  const explicitLocale = readLocalePreference(dir);
  activeLocale = resolveDesktopLocale({ explicitLocale, envLocale, systemLocale });
  return activeLocale;
}

function getLocale() {
  return activeLocale ?? resolveDesktopLocale();
}

function setLocale(next, { dir, envLocale, systemLocale } = {}) {
  if (next == null) {
    writeLocalePreference(dir, null);
    activeLocale = resolveDesktopLocale({ envLocale, systemLocale });
    return activeLocale;
  }
  const normalized = normalizeLocale(next);
  if (!normalized) return getLocale();
  writeLocalePreference(dir, normalized);
  activeLocale = normalized;
  return activeLocale;
}

function interpolate(template, vars) {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(vars, key) ? String(vars[key]) : match));
}

function t(key, vars, locale = getLocale()) {
  const resolved = normalizeLocale(locale) || 'en';
  const table = MESSAGES[resolved] || MESSAGES.en;
  const template = Object.hasOwn(table, key) ? table[key] : Object.hasOwn(MESSAGES.en, key) ? MESSAGES.en[key] : key;
  return interpolate(template, vars);
}

function createTranslator(locale) {
  const resolved = normalizeLocale(locale) || 'en';
  return (key, vars) => t(key, vars, resolved);
}

function pickMessages(locale, keys) {
  const resolved = normalizeLocale(locale) || 'en';
  const out = {};
  for (const key of keys) {
    out[key] = t(key, undefined, resolved);
  }
  return out;
}

module.exports = {
  MESSAGES,
  SUPPORTED_LOCALES,
  createTranslator,
  getLocale,
  initLocale,
  normalizeLocale,
  pickMessages,
  readLocalePreference,
  resolveDesktopLocale,
  setLocale,
  t,
  writeLocalePreference,
};
