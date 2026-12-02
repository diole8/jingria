const { app, BrowserWindow, Tray, Menu, shell, session, nativeImage, ipcMain, Notification } = require('electron');
const path = require('path');

const APP_URL = 'https://jingria.ru';
const ICON_PATH = path.join(__dirname, 'build', 'icon.ico');
const NEW_TICKET_COOLDOWN_MS = 5000;

let mainWindow = null;
let tray = null;
let isQuitting = false;
let trayNotificationShown = false;
let lastAlertAt = 0;

// Запрет запуска второй копии приложения
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Включение автозапуска при первом старте (только в собранном .exe)
function initAutoLaunch() {
  if (!app.isPackaged) return;
  const settings = app.getLoginItemSettings();
  if (!settings.wasOpenedAtLogin && !settings.openAtLogin) {
    app.setLoginItemSettings({
      openAtLogin: true,
      path: app.getPath('exe')
    });
  }
}

function getOfflineHtml() {
  return `data:text/html;charset=utf-8,${encodeURIComponent(`
    <!DOCTYPE html>
    <html lang="ru">
    <head>
      <meta charset="UTF-8">
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          background: #f4f6f9; color: #1f2937;
          display: flex; flex-direction: column; align-items: center; justify-content: center;
          height: 100vh; margin: 0; text-align: center;
        }
        .card {
          background: #fff; padding: 32px 40px; border-radius: 12px;
          box-shadow: 0 4px 20px rgba(0,0,0,0.08); max-width: 420px;
        }
        h2 { margin-top: 0; color: #111827; }
        p { color: #4b5563; line-height: 1.5; }
        button {
          margin-top: 16px; padding: 10px 24px; font-size: 15px; font-weight: 600;
          color: #fff; background: #2563eb; border: none; border-radius: 8px; cursor: pointer;
        }
        button:hover { background: #1d4ed8; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>Нет подключения к серверу Ингрия</h2>
        <p>Проверьте соединение с интернетом или доступность сайта <b>jingria.ru</b>.</p>
        <button onclick="window.location.href='${APP_URL}'">Повторить подключение</button>
      </div>
    </body>
    </html>
  `)}`;
}

function bringWindowToFront({ title, body, autoShow = true }) {
  if (!mainWindow) return;

  const now = Date.now();
  if (now - lastAlertAt < NEW_TICKET_COOLDOWN_MS) {
    return;
  }
  lastAlertAt = now;

  if (Notification.isSupported()) {
    const notif = new Notification({
      title: title || 'Новая заявка',
      body: body || 'Поступила новая заявка в журнале «Ингрия»',
      icon: ICON_PATH
    });
    notif.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
    notif.show();
  }

  if (autoShow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(false);
      }
    }, 400);
  } else if (!mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'Ингрия — Журнал приёма заявок',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // Разрешаем системные уведомления для домена jingria.ru
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const url = webContents.getURL();
    if (permission === 'notifications' && url.startsWith(APP_URL)) {
      return callback(true);
    }
    callback(false);
  });

  mainWindow.loadURL(APP_URL);

  // Обработка сбоя сети при загрузке
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    if (validatedURL.startsWith(APP_URL) && errorCode !== -3) {
      mainWindow.loadURL(getOfflineHtml());
    }
  });

  // Обработка всплывающих окон (печать about:blank и внешние ссылки)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url.startsWith(APP_URL)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 750,
          icon: ICON_PATH,
          autoHideMenuBar: true
        }
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Сворачивание в трей вместо закрытия по крестику
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      if (tray && !trayNotificationShown) {
        tray.displayBalloon({
          iconType: 'info',
          title: 'Ингрия работает в фоне',
          content: 'Журнал заявок свёрнут в трей и продолжает отслеживать новые заявки.'
        });
        trayNotificationShown = true;
      }
    }
  });
}

function updateTrayMenu() {
  const autoLaunchEnabled = app.getLoginItemSettings().openAtLogin;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Открыть журнал «Ингрия»',
      click: () => {
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: 'Обновить страницу',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.webContents.reloadIgnoringCache();
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Запускать вместе с Windows',
      type: 'checkbox',
      checked: autoLaunchEnabled,
      click: (menuItem) => {
        app.setLoginItemSettings({
          openAtLogin: menuItem.checked,
          path: app.getPath('exe')
        });
        updateTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: 'Выход из программы',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

function createTray() {
  const icon = nativeImage.createFromPath(ICON_PATH);
  tray = new Tray(icon);
  tray.setToolTip('Ингрия — Журнал приёма заявок');

  tray.on('click', () => {
    if (mainWindow.isVisible()) {
      mainWindow.focus();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  updateTrayMenu();
}

ipcMain.on('ingria:new-ticket', (event, payload) => {
  // Проверяем, что событие пришло именно со страницы jingria.ru
  const senderUrl = event.senderFrame?.url || '';
  if (!senderUrl.startsWith(APP_URL)) return;
  bringWindowToFront(payload || {});
});

app.whenReady().then(() => {
  app.setAppUserModelId('ru.jingria.desktop');
  initAutoLaunch();
  createWindow();
  createTray();
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
