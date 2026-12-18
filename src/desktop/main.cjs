const { app, BrowserWindow, ipcMain, dialog, Menu, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { startEngine } = require('./bridge.cjs');
const { projectRequests } = require('./projects.cjs');
const { clampBoundsToDisplays } = require('./windowBounds.cjs');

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
        ? startEngine(exe, ['--async-events'])
        : startEngine(pythonCmd, ['-m', 'arction.editor.rpc', '--async-events'], {
            cwd: path.join(__dirname, '..'),
          });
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
    let popoutWin = null;
    const boundsFile = path.join(app.getPath('userData'), 'inspector-window-bounds.json');

    function readPopoutBounds() {
      try {
        return JSON.parse(fs.readFileSync(boundsFile, 'utf8'));
      } catch {
        return { width: 460, height: 760 };
      }
    }

    function savePopoutBounds(b) {
      try {
        fs.writeFileSync(boundsFile, JSON.stringify(b), { mode: 0o600 });
      } catch {
        // Ignore persistence errors on read-only profiles.
      }
    }

    function clampOpenWindows() {
      const displays = screen.getAllDisplays();
      for (const targetWin of [win, popoutWin]) {
        if (!targetWin || targetWin.isDestroyed()) continue;
        const next = clampBoundsToDisplays(targetWin.getBounds(), displays);
        targetWin.setBounds(next);
      }
    }

    screen.on('display-removed', clampOpenWindows);
    screen.on('display-metrics-changed', clampOpenWindows);

    ipcMain.handle('studio:popout-open', (event) => {
      if (event.senderFrame !== win.webContents.mainFrame) throw Error('Invalid sender');
      if (popoutWin && !popoutWin.isDestroyed()) {
        clampOpenWindows();
        popoutWin.focus();
        return { open: true };
      }
      const clamped = clampBoundsToDisplays(readPopoutBounds(), screen.getAllDisplays());
      popoutWin = new BrowserWindow({
        ...clamped,
        minWidth: 360,
        minHeight: 420,
        title: 'Properties — Arction Studio',
        backgroundColor: '#0c141f',
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
        },
      });
      popoutWin.on('moved', () => {
        if (popoutWin && !popoutWin.isDestroyed()) savePopoutBounds(popoutWin.getBounds());
      });
      popoutWin.on('resized', () => {
        if (popoutWin && !popoutWin.isDestroyed()) savePopoutBounds(popoutWin.getBounds());
      });
      popoutWin.once('closed', () => {
        popoutWin = null;
      });
      popoutWin.loadFile(path.join(__dirname, 'build/ui/studio.html'), {
        query: { popout: 'inspector' },
      });
      return { open: true };
    });

    ipcMain.on('studio:popout-sync', (event, payload) => {
      if (event.senderFrame === win.webContents.mainFrame && popoutWin && !popoutWin.isDestroyed()) {
        popoutWin.webContents.send('studio:popout-state', payload);
      }
    });

    ipcMain.on('studio:popout-commit', (event, payload) => {
      if (popoutWin && !popoutWin.isDestroyed() && event.senderFrame === popoutWin.webContents.mainFrame) {
        if (!win.isDestroyed()) win.webContents.send('studio:popout-commit', payload);
      }
    });

    win.once('closed', () => {
      if (popoutWin && !popoutWin.isDestroyed()) popoutWin.close();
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
