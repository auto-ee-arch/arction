const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { startEngine } = require('./bridge.cjs');

const commands = new Set([
  'project.getTree',
  'project.getGraph',
  'project.diff',
  'project.validate',
  'project.save',
  'entity.get',
  'entity.create',
  'entity.update',
  'entity.delete',
  'entity.rename',
  'entity.references',
  'relation.connect',
  'relation.disconnect',
  'history.undo',
  'history.redo',
]);
if (!app.requestSingleInstanceLock()) app.quit();
else
  app.whenReady().then(() => {
    const engineDir = app.isPackaged
      ? path.join(process.resourcesPath, 'engine')
      : path.join(__dirname, 'build/engine');
    const exe = path.join(engineDir, 'arction-engine.exe');
    const engine =
      app.isPackaged || (process.platform === 'win32' && fs.existsSync(exe))
        ? startEngine(exe, [])
        : startEngine('python', ['-m', 'arction.editor.rpc'], { cwd: path.join(__dirname, '..') });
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
      if (event.sender === win.webContents) dirty = !!value;
    });
    ipcMain.on('studio:exit', (event) => {
      if (event.sender === win.webContents) {
        closing = true;
        win.close();
      }
    });
    ipcMain.handle('studio:request', async (event, method, params) => {
      if (event.senderFrame !== win.webContents.mainFrame) throw Error('Invalid sender');
      if (method === 'project.open') {
        const result = await dialog.showOpenDialog(
          win,
          params.folder
            ? { title: 'Open Arction project', properties: ['openDirectory'] }
            : {
                title: 'Open arction.yaml',
                properties: ['openFile'],
                filters: [{ name: 'Project manifest', extensions: ['yaml'] }],
              },
        );
        if (result.canceled) return null;
        return engine.request(method, { path: result.filePaths[0] });
      }
      if (!commands.has(method)) throw Error('Unknown command');
      return engine.request(method, params);
    });
    win.loadFile(path.join(__dirname, 'build/ui/studio.html'));
  });
