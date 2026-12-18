const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { startEngine } = require('./bridge.cjs');
const { projectRequests } = require('./projects.cjs');

if (!app.requestSingleInstanceLock()) app.quit();
else
  app.whenReady().then(() => {
    const engineDir = app.isPackaged
      ? path.join(process.resourcesPath, 'engine')
      : path.join(__dirname, 'build/engine');
    const binaryName = process.platform === 'win32' ? 'arction-engine.exe' : 'arction-engine';
    const exe = path.join(engineDir, binaryName);
    const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
    const engine =
      app.isPackaged || fs.existsSync(exe)
        ? startEngine(exe, [])
        : startEngine(pythonCmd, ['-m', 'arction.editor.rpc'], { cwd: path.join(__dirname, '..') });
    Menu.setApplicationMenu(null);
    const win = new BrowserWindow({
      icon: path.join(__dirname, 'Arction_1.png'),
      width: 1580,
      height: 980,
      minWidth: 1120,
      minHeight: 710,
      backgroundColor: '#0c141f',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
      },
    });
    app.on('second-instance', () => {
      win.restore();
      win.focus();
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    let dirty = false;
    let closing = false;
    win.on('close', (event) => {
      if (dirty && !closing) {
        event.preventDefault();
        win.webContents.send('studio:close');
      }
    });
    win.once('closed', () => {
      engine.stop();
      app.quit();
    });
    ipcMain.on('studio:dirty', (event, value) => {
      if (event.senderFrame === win.webContents.mainFrame) dirty = !!value;
    });
    ipcMain.on('studio:exit', (event) => {
      if (event.senderFrame === win.webContents.mainFrame) {
        closing = true;
        win.close();
      }
    });
    let watcher;
    let watchTimer;
    function stopObservingProject() {
      watcher?.close();
      watcher = undefined;
      clearTimeout(watchTimer);
    }
    function observeProject(root) {
      stopObservingProject();
      try {
        watcher = fs.watch(root, { recursive: true }, (_event, file) => {
          if (file && (String(file).split(/[/\\]/).some((part) => part.startsWith('.')))) return;
          clearTimeout(watchTimer);
          watchTimer = setTimeout(() => {
            if (!win.isDestroyed()) win.webContents.send('studio:external-change');
          }, 250);
        });
        watcher.on('error', () => stopObservingProject());
      } catch {
        // The studio's periodic source comparison also handles unsupported filesystems.
      }
    }
    win.once('closed', () => {
      stopObservingProject();
    });
    engine.onEvent((event, params) => {
      if (!win.isDestroyed()) {
        win.webContents.send('studio:event', { event, params });
      }
    });
    const request = projectRequests(engine, async (options) => {
      const result = await dialog.showOpenDialog(win, options);
      return result.canceled ? null : result.filePaths[0];
    }, app.getPath('userData'));
    ipcMain.handle('studio:request', async (event, method, params) => {
      if (event.senderFrame !== win.webContents.mainFrame) throw Error('Invalid sender');
      const result = await request(method, params);
      if (method === 'project.close') stopObservingProject();
      else if ((method === 'project.open' || method === 'project.create') && result?.root)
        observeProject(result.root);
      return result;
    });
    win.loadFile(path.join(__dirname, 'build/ui/studio.html'));
  });
