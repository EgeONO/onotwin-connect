// The file the shortcuts open: open/setup-page.html beside the settings. The page's port can change
// (pagePort.mjs) and a shortcut cannot follow it, so the shortcuts open this file and Connect keeps
// it right: while the page is up it leads straight to it, and otherwise it says that Connect is not
// running and looks again by itself.
//
// The settings folder is closed to ordinary users on an installed Connect; the installer lets them
// read this one folder in it. So nothing but the page's address is ever written here.
// An .html file, not a web link (.url): a link may start a program, a page can only open a page.
// No dependencies.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const LINK_FOLDER = 'open'
export const LINK_FILE = 'setup-page.html'

// Both languages at once: whoever opens it may not have chosen one yet.
const TEXTS = {
  open: ['Kurulum ekranı açılıyor.', 'Opening the setup page.'],
  waiting: [
    'OnoTwin Connect şu anda çalışmıyor. Bilgisayar yeni açıldıysa birkaç dakika içinde başlar; bu sayfa kendiliğinden yeniden dener. Başlamazsa Windows\'un Hizmetler penceresinden OnoTwin Connect hizmetini başlatın.',
    'OnoTwin Connect is not running at the moment. If the computer has just started, it will be up in a few minutes; this page tries again by itself. If it does not start, start the OnoTwin Connect service in the Services window of Windows.',
  ],
  off: [
    'OnoTwin Connect\'in kurulum ekranı ayarlardan kapatılmış (config.json içinde ui.enabled).',
    'The setup page of OnoTwin Connect is turned off in its settings (ui.enabled in config.json).',
  ],
}

/**
 * @param {'open' | 'waiting' | 'off'} state
 * @param {number} [port]   with 'open'
 */
export function linkHtml(state, port) {
  const url = state === 'open' ? `http://127.0.0.1:${Number(port)}/` : null
  const refresh = url ? `0;url=${url}` : state === 'waiting' ? '3' : null
  const [tr, en] = TEXTS[state]
  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">\n` : ''}<title>OnoTwin Connect</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;background:#0f1216;color:#d7dce2;font:16px/1.6 system-ui,sans-serif}main{max-width:34rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 1rem}a{color:inherit}</style>
</head>
<body>
<main>
<h1>OnoTwin Connect</h1>
<p>${tr}</p>
<p lang="en">${en}</p>
${url ? `<p><a href="${url}">${url}</a></p>\n` : ''}</main>
</body>
</html>
`
}

/** Writes the file, whole or not at all. Returns what went wrong, or null: Connect runs without it. */
export function writeLink(dataDir, state, port) {
  const dir = join(dataDir, LINK_FOLDER), file = join(dir, LINK_FILE)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${file}.tmp`, linkHtml(state, port))
    renameSync(`${file}.tmp`, file)
    return null
  } catch (e) { return e.message }
}
