const { app, BrowserWindow, shell } = require('electron');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const http = require('node:http');

const projectRoot = app.isPackaged
  ? join(process.resourcesPath, 'app')
  : join(__dirname, '..');
const PORT = Number(process.env.FACTURAPRO_DESKTOP_PORT || 4175);
let serverProcess = null;
let mainWindow = null;

function loadEnvironment() {
  const envPath = join(projectRoot, '.env');
  if (existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (error) {
      console.warn('No se pudo leer .env:', error.message);
    }
  }
  process.env.PORT = String(PORT);
  process.env.HOST = '127.0.0.1';
}

function startServer() {
  serverProcess = spawn(process.execPath, [join(projectRoot, 'server.mjs')], {
    cwd: projectRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  });
  serverProcess.on('exit', (code) => {
    if (code) console.error('El servidor local terminó con código', code);
  });
}

function waitForServer(attempts = 60) {
  return new Promise((resolve, reject) => {
    const tryOnce = (remaining) => {
      const request = http.get(`http://127.0.0.1:${PORT}/`, (response) => {
        response.resume();
        resolve();
      });
      request.on('error', () => {
        if (remaining <= 0) reject(new Error('El servidor local no respondió.'));
        else setTimeout(() => tryOnce(remaining - 1), 500);
      });
    };
    tryOnce(attempts);
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    autoHideMenuBar: true,
    backgroundColor: '#070b14',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  await mainWindow.loadURL(`http://127.0.0.1:${PORT}/sistema_de_facturaci_n_comercial_panam_usd_itbms.html`);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(async () => {
  loadEnvironment();
  startServer();
  try {
    await waitForServer();
    await createWindow();
  } catch (error) {
    console.error(error);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (serverProcess) serverProcess.kill();
  app.quit();
});

app.on('before-quit', () => {
  if (serverProcess) serverProcess.kill();
});
