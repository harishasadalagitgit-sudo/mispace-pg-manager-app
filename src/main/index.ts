import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'path'
import { writeFile, readFile } from 'fs/promises'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { pdf as pdfParse } from 'pdf-parse'
import icon from '../../resources/icon.png?asset'

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.mispace.pgmanager')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  ipcMain.handle(
    'export-csv',
    async (_event, { content, defaultFileName }: { content: string; defaultFileName: string }) => {
      const { filePath, canceled } = await dialog.showSaveDialog({
        defaultPath: defaultFileName,
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      })
      if (canceled || !filePath) return { ok: false }
      await writeFile(filePath, content, 'utf-8')
      return { ok: true, path: filePath }
    }
  )

  ipcMain.handle(
    'export-binary',
    async (_event, { data, defaultFileName }: { data: Uint8Array; defaultFileName: string }) => {
      const { filePath, canceled } = await dialog.showSaveDialog({
        defaultPath: defaultFileName,
        filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
      })
      if (canceled || !filePath) return { ok: false }
      await writeFile(filePath, Buffer.from(data))
      return { ok: true, path: filePath }
    }
  )

  ipcMain.handle('import-binary', async () => {
    const { filePaths, canceled } = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Excel Workbook', extensions: ['xlsx', 'xls', 'csv'] }]
    })
    if (canceled || !filePaths[0]) return { ok: false }
    const buffer = await readFile(filePaths[0])
    return { ok: true, path: filePaths[0], data: new Uint8Array(buffer) }
  })

  ipcMain.handle('import-pdf-statement', async () => {
    const { filePaths, canceled } = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'PDF Bank Statement', extensions: ['pdf'] }]
    })
    if (canceled || !filePaths[0]) return { ok: false }
    const buffer = await readFile(filePaths[0])
    const result = await pdfParse(buffer)
    return { ok: true, path: filePaths[0], text: result.text }
  })

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
