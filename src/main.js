const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const INDEX_FILE = path.join(__dirname, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_FILE).href;

let mainWindow;
let fileToOpenOnStartup = null;
let hasUnsavedEdits = false;
let closeConfirmed = false;

// Parse arguments to find Markdown files
function parseArgv(argv) {
  // On packaged Windows apps, argv[0] is executable, argv[1] could be the file
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg && !arg.startsWith('--') && (arg.toLowerCase().endsWith('.md') || arg.toLowerCase().endsWith('.markdown') || arg.toLowerCase().endsWith('.txt'))) {
      try {
        if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
          return path.resolve(arg);
        }
      } catch (e) {
        // Ignore errors
      }
    }
  }
  return null;
}

// Check command-line arguments on launch
fileToOpenOnStartup = parseArgv(process.argv);

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      
      const filePath = parseArgv(commandLine);
      if (filePath) {
        mainWindow.webContents.send('open-file', filePath);
      }
    }
  });

  app.whenReady().then(() => {
    createWindow();
    
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

// Only the app's own page may use the file functions below
function isAppPage(event) {
  const url = event.senderFrame && event.senderFrame.url;
  return Boolean(url) && url.split(/[?#]/)[0].toLowerCase() === INDEX_URL.toLowerCase();
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAppPage(event)) throw new Error('Not allowed');
    return listener(event, ...args);
  });
}

function openInBrowser(url) {
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
}

// Links never replace the app's page: web links go to the default browser
function keepAppPage(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    event.preventDefault();
    openInBrowser(event.url);
  });
}

function askBeforeClosing(event) {
  if (!hasUnsavedEdits || closeConfirmed) return;
  event.preventDefault();
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning',
    message: 'Save your changes before closing?',
    detail: 'If you don\'t save, your changes will be lost.',
    buttons: ['Save', 'Don\'t save', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  });
  if (choice === 0) mainWindow.webContents.send('save-and-close');
  if (choice === 1) closeNow();
}

function closeNow() {
  closeConfirmed = true;
  if (mainWindow) mainWindow.close();
}

function createWindow() {
  hasUnsavedEdits = false;
  closeConfirmed = false;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false, // frameless window for modern, custom-designed UI
    transparent: false,
    backgroundColor: '#0a0a0c',
    icon: path.join(__dirname, 'assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  keepAppPage(mainWindow.webContents);
  mainWindow.on('close', askBeforeClosing);
  mainWindow.loadFile(INDEX_FILE);

  // Open dev tools in development mode if run with --dev
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Quit when all windows are closed, except on macOS
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handler - Read file content safely
handle('read-file', async (event, filePath) => {
  try {
    const resolvedPath = path.resolve(filePath);
    const content = fs.readFileSync(resolvedPath, 'utf8');
    const stats = fs.statSync(resolvedPath);
    return {
      success: true,
      content: content,
      name: path.basename(resolvedPath),
      path: resolvedPath,
      mtime: stats.mtime
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
});

// IPC Handler - Save file content. `expected` is the text the app last read: if
// the file holds something else by now, nothing is written.
handle('save-file', async (event, filePath, content, expected) => {
  try {
    const resolvedPath = path.resolve(filePath);
    if (typeof expected === 'string' && fs.existsSync(resolvedPath) &&
        fs.readFileSync(resolvedPath, 'utf8') !== expected) {
      return { success: false, conflict: true };
    }
    fs.writeFileSync(resolvedPath, content, 'utf8');
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
});

// IPC Handler - Open File Dialog
handle('show-open-dialog', async () => {
  if (!mainWindow) return null;
  
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Markdown Files', extensions: ['md', 'markdown', 'txt'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });

  if (result.canceled) {
    return null;
  }

  // Read all selected files
  const fileInfos = [];
  for (const filePath of result.filePaths) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      fileInfos.push({
        name: path.basename(filePath),
        path: filePath,
        content: content
      });
    } catch (e) {
      // Skip failed files
    }
  }
  return fileInfos;
});

// IPC Handler - Get startup file
handle('get-startup-file', async () => {
  const file = fileToOpenOnStartup;
  fileToOpenOnStartup = null; // Clear it after consumed
  if (file) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      return {
        name: path.basename(file),
        path: file,
        content: content
      };
    } catch (e) {
      return null;
    }
  }
  return null;
});

// Unsaved edits, reported by the page
ipcMain.on('set-unsaved', (event, value) => {
  if (isAppPage(event)) hasUnsavedEdits = Boolean(value);
});

ipcMain.on('close-now', (event) => {
  if (isAppPage(event)) closeNow();
});

// Window controls IPC
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});

handle('is-window-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});
