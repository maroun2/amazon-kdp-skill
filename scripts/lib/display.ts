import { spawn } from 'node:child_process'

/** Headful Chromium on Linux needs a display (KDP rejects some headless uploads). Starts a private Xvfb. */
export async function withDisplay<T>(fn: () => Promise<T>): Promise<T> {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return fn()
  const display = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  try {
    const number = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Xvfb did not become ready. Install Xvfb or provide DISPLAY.')), 5000)
      let buffer = ''
      display.once('error', e => { clearTimeout(timer); reject(e) })
      display.once('exit', code => { clearTimeout(timer); reject(Error(`Xvfb exited (${code}).`)) })
      display.stdio[3]?.on('data', chunk => {
        buffer += chunk.toString()
        if (/^\d+\n/.test(buffer)) { clearTimeout(timer); resolve(buffer.trim()) }
      })
    })
    process.env.DISPLAY = `:${number}`
    return await fn()
  } finally {
    delete process.env.DISPLAY
    display.kill('SIGTERM')
  }
}
