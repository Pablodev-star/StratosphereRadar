// Stratosphere Radar desktop: Electron shell around the web app with a built-in local data relay
// (no CORS limits, no third-party relay needed).
import { app, BrowserWindow, shell, Menu } from 'electron';
import { join } from 'node:path';
import { startServer } from './server.mjs';

app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('force_high_performance_gpu');

let win;
async function create() {
  const { port } = await startServer(join(import.meta.dirname, 'app'));
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 360, minHeight: 600, backgroundColor: '#000000', title: 'Stratosphere Radar',
    icon: join(import.meta.dirname, 'icon.png'), autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  Menu.setApplicationMenu(null);
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('did-finish-load', () => win.webContents.executeJavaScript('window.SR_DESKTOP = true'));
  win.webContents.on('before-input-event', (e, input) => { if (input.key === 'F11' && input.type === 'keyDown') win.setFullScreen(!win.isFullScreen()); });
  await win.loadURL(`http://127.0.0.1:${port}/`);
}
app.whenReady().then(create);
app.on('window-all-closed', () => app.quit());
