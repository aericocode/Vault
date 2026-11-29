'use strict';
/**
 * Vault — production exe build (Node SEA). One command, repeatable:
 *
 *   npm run build:exe        (→ node tools/sea/build-app.js)
 *
 * Produces dist/Vault/ — a self-contained PORTABLE folder:
 *   Vault.exe                server + CLI, all JS bundled inside the binary,
 *                            PLUS the client assets (css/ player-lib/ images/
 *                            db-viewer.html) minified and embedded as SEA
 *                            assets — served from memory, nothing readable
 *                            ships on disk (server/index.js embedded layer)
 *   runtime/node_modules/    the native SQLite addons (can't live in the blob)
 *                            and onnxruntime-node (face search), trimmed to
 *                            this platform's CPU runtime (see ONNX_FILES)
 *   diarize_service.py, opus_translate.py     python sidecars (spawned by
 *                            path.join(__dirname,…) which inside a SEA exe
 *                            resolves to the exe's own directory)
 *   7-Zip/                   the 7-Zip program for Share privately (7za.exe
 *                            on Windows, 7zzs on Linux, mode 755) and its
 *                            License.txt, from vendor/7zip/ after its SHA-256
 *                            is checked against vendor/7zip/SHA256SUMS
 *   README.txt, SETUP.md, LICENSE, THIRD-PARTY.txt
 *
 * All app data (vault.db, thumbnails/, trash/, models/, …) is created
 * NEXT TO THE EXE on first run (lib/approot.js anchors every path there when
 * sea.isSea()), so the folder can be cut-pasted anywhere.
 *
 * Prereqs: repo node_modules installed (esbuild, postject are devDeps).
 * The exe is UNSIGNED (Phase 5 skipped) — postject's "signature seems
 * corrupted" warning is expected: injecting invalidates node.exe's original
 * Microsoft signature. SmartScreen may warn on other machines.
 *
 * Linux (run the same command on Linux): the program is dist/Vault/Vault (no
 * .exe, mode 755), README.txt has the Linux text, and the folder is packed as
 * dist/Vault-v<version>-linux-x64.tar.gz with a top-level Vault/ folder (tar
 * keeps the exec bit; a zip would lose it). Build on the OLDEST glibc you
 * want to support (CI: ubuntu-22.04), since the node binary and the native
 * addons link against the build machine's glibc. Windows output is unchanged.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'dist', 'Vault');
const BUILD = path.join(REPO, 'dist', '.build');
const NM = path.join(REPO, 'node_modules');
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const IS_WIN = process.platform === 'win32';
// The program's file name: Vault.exe on Windows, plain Vault elsewhere.
const EXE_NAME = IS_WIN ? 'Vault.exe' : 'Vault';

// Native addons + their runtime deps (flat closure, verified by the Phase 0
// spike incl. an isolation test with repo node_modules hidden).
const RUNTIME_PKGS = ['better-sqlite3', 'better-sqlite3-multiple-ciphers', 'bindings', 'file-uri-to-path'];

// onnxruntime-node (face search, lib/faces/engine.js) ships 288 MB of binaries
// for every platform plus DirectML/DXC DLLs we never load (CPU provider only).
// Copy just what this platform's CPU runtime needs; the worker thread loads it
// from runtime/node_modules via createRequire like the SQLite addons.
const ORT_BIN = `bin/napi-v6/${process.platform}/${process.arch}`;
const ONNX_FILES = {
  'onnxruntime-node': ['package.json', 'dist', `${ORT_BIN}/onnxruntime_binding.node`,
    `${ORT_BIN}/${process.platform === 'win32' ? 'onnxruntime.dll' : process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1'}`],
  'onnxruntime-common': ['package.json', 'dist/cjs'],
};

// Client assets served to the browser — minified and EMBEDDED in the exe as
// SEA assets (served from memory by server/index.js); nothing ships loose.
const CLIENT_ASSETS = ['db-viewer.html', 'css', 'player-lib', 'images'];

// Python sidecars spawned from disk (see lib/subtitles/{diarizer,translator}.js).
const PY_SIDECARS = ['lib/subtitles/diarize_service.py', 'lib/subtitles/opus_translate.py'];

// Docs shipped loose in the folder so a zip user can read them without GitHub.
const DOCS = ['SETUP.md', 'LICENSE'];

const step = (m) => console.log('\n### ' + m);
const die = (m, e) => { console.error('BUILD FAILED: ' + m + (e ? ' — ' + (e.message || e) : '')); process.exit(1); };

const t0 = Date.now();

/* 0 ── native addon check (nodejs/node#65446) */
// Node 24.19.0+ HEADERS compile a RemoveEnvironmentCleanupHook call into every
// node::ObjectWrap destructor, but no 24.x runtime can serve it outside a JS
// context: the addon aborts with "Assertion failed: (env) != nullptr" whenever
// GC frees a better-sqlite3 Statement/Database. It follows the headers the addon
// was compiled against, not the runtime. v3.7.2 shipped like that (CI built with
// 24.20.0). A good build imports only AddEnvironmentCleanupHook. CI pins the
// headers via npm_config_target in release.yml; drop this check once a 24.x
// release carries the fix. Runs first so a bad addon never touches dist/.
step('native addon check (nodejs/node#65446)');
for (const pkg of ['better-sqlite3', 'better-sqlite3-multiple-ciphers']) {
  let bin;
  try { bin = fs.readFileSync(path.join(NM, pkg, 'build', 'Release', 'better_sqlite3.node')); }
  catch (e) { die(pkg + ' native addon missing (npm ci first)', e); }
  let headers = 'unknown';   // prebuilt downloads carry no config.gypi
  try {
    const gypi = fs.readFileSync(path.join(NM, pkg, 'build', 'config.gypi'), 'utf8');
    headers = (gypi.match(/"nodedir":\s*"[^"]*?(\d+\.\d+\.\d+)"/) || [])[1] || headers;
  } catch { /* keep 'unknown' */ }
  if (bin.includes('RemoveEnvironmentCleanupHook')) {
    die(pkg + ' was compiled against Node ' + headers + ' headers and would crash on garbage ' +
      'collection (nodejs/node#65446). Rebuild it against 24.18.1 headers: ' +
      'set npm_config_target=24.18.1 and npm_config_disturl=https://nodejs.org/dist, ' +
      'then npm rebuild better-sqlite3 better-sqlite3-multiple-ciphers');
  }
  console.log('  ' + pkg + ': ok (Node ' + headers + ' headers)');
}
{
  // onnxruntime-node is N-API (no ObjectWrap from node.h), so it should never
  // import the hook; checked anyway because the crash would be the same.
  const ort = path.join(NM, 'onnxruntime-node', 'bin', 'napi-v6', process.platform, process.arch, 'onnxruntime_binding.node');
  let bin;
  try { bin = fs.readFileSync(ort); } catch (e) { die('onnxruntime-node native addon missing (npm ci first)', e); }
  if (bin.includes('RemoveEnvironmentCleanupHook')) {
    die('onnxruntime_binding.node imports RemoveEnvironmentCleanupHook (nodejs/node#65446): pick an onnxruntime-node build made against <= 24.18.1 headers');
  }
  console.log('  onnxruntime-node: ok (N-API, no RemoveEnvironmentCleanupHook)');
}

/* 0b ── the shipped 7-Zip program (Share privately), checked before dist/ is touched */
step('7-Zip program check (vendor/7zip/SHA256SUMS)');
const SEVENZIP = (() => {
  const { shippedFor, SHIPPED_APP_DIR } = require(path.join(REPO, 'lib', 'share', 'sevenzip.js'));
  const vendor7z = require('./vendor-7zip');
  const s = shippedFor();
  if (!s) {
    console.log(`  none shipped for ${process.platform}-${process.arch}: Share privately will use an installed 7-Zip`);
    return null;
  }
  const rel = `${s.vendorDir}/${s.file}`;
  let r;
  try { r = vendor7z.verify([rel])[0]; } catch (e) { die('vendor/7zip/SHA256SUMS', e); }
  if (!r.expected) die(`vendor/7zip/${rel} is not listed in vendor/7zip/SHA256SUMS`);
  if (!r.actual) die(`vendor/7zip/${rel} is missing`);
  if (!r.ok) die(`vendor/7zip/${rel} does not match vendor/7zip/SHA256SUMS (expected ${r.expected}, got ${r.actual})`);
  // The app checks its copy against the value built into lib/share/sevenzip.js
  // before it first runs it; that value must be this one.
  if (s.sha256 !== r.actual) die(`lib/share/sevenzip.js SHIPPED sha256 for ${rel} (${s.sha256}) does not match vendor/7zip/SHA256SUMS (${r.actual})`);
  if (!fs.existsSync(path.join(vendor7z.VENDOR_DIR, s.vendorDir, 'License.txt'))) die(`vendor/7zip/${s.vendorDir}/License.txt is missing`);
  console.log(`  vendor/7zip/${rel}: ok (sha256 ${r.actual})`);
  return { src: path.join(vendor7z.VENDOR_DIR, s.vendorDir), file: s.file, appDir: SHIPPED_APP_DIR, sha256: r.actual };
})();

/* 1 ── clean output */
step('clean dist/');
try {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(BUILD, { recursive: true });
} catch (e) { die('clean (is a previous Vault.exe still running?)', e); }

/* 2 ── bundle the whole app into one script */
step('esbuild bundle (vault.js → bundle.js)');
try {
  const esbuild = require(path.join(NM, 'esbuild'));
  const r = esbuild.buildSync({
    absWorkingDir: REPO,
    entryPoints: ['vault.js'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: path.join(BUILD, 'bundle.js'),
    // Loaded at runtime via createRequire from runtime/node_modules (native)
    external: ['better-sqlite3', 'better-sqlite3-multiple-ciphers', 'onnxruntime-node', 'onnxruntime-common'],
    // minify obscures the embedded server code further + shrinks the blob.
    // Trade-off: customer stack traces are unreadable — acceptable for now.
    minify: true,
    sourcemap: false,
    logLevel: 'warning',
  });
  if (r.errors && r.errors.length) die('esbuild reported errors');
  const kb = (fs.statSync(path.join(BUILD, 'bundle.js')).size / 1024).toFixed(0);
  console.log(`bundle.js: ${kb} KB`);
} catch (e) { die('esbuild', e); }

/* 3 ── minify client assets → SEA asset map */
// JS: whitespace+syntax only — player-lib is load-order globals across files
// (state.js declares, cards.js reads, …), so identifier renaming would sever
// the cross-file references. CSS minifies fully. HTML just loses comments.
step('minify client assets (embedded, served from memory)');
const seaAssets = {};   // key ('css/tiles.css') → path relative to BUILD
try {
  const esbuild = require(path.join(NM, 'esbuild'));
  let files = 0, before = 0, after = 0;

  const addAsset = (rel, buf) => {
    const dst = path.join(BUILD, 'assets', rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
    seaAssets[rel.replace(/\\/g, '/')] = path.join('assets', rel);
    files++; after += buf.length;
  };

  const minifyOne = (rel, abs) => {
    const ext = path.extname(abs).toLowerCase();
    const raw = fs.readFileSync(abs);
    before += raw.length;
    if (ext === '.js') {
      const r = esbuild.transformSync(raw.toString('utf8'), {
        loader: 'js', target: 'es2022',
        minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false,
      });
      addAsset(rel, Buffer.from(r.code));
    } else if (ext === '.css') {
      const r = esbuild.transformSync(raw.toString('utf8'), { loader: 'css', minify: true });
      addAsset(rel, Buffer.from(r.code));
    } else if (ext === '.html') {
      addAsset(rel, Buffer.from(raw.toString('utf8').replace(/<!--[\s\S]*?-->/g, '')));
    } else {
      addAsset(rel, raw);   // svg/png/… verbatim
    }
  };

  const walk = (rel) => {
    const abs = path.join(REPO, rel);
    if (!fs.existsSync(abs)) { console.log('  (skip, missing: ' + rel + ')'); return; }
    if (fs.statSync(abs).isDirectory()) {
      for (const f of fs.readdirSync(abs)) walk(path.join(rel, f));
    } else {
      minifyOne(rel, abs);
    }
  };
  for (const a of CLIENT_ASSETS) walk(a);
  console.log(`${files} assets: ${(before / 1024).toFixed(0)} KB → ${(after / 1024).toFixed(0)} KB`);
} catch (e) { die('minify client assets', e); }

/* 3b ── worker threads that load their own file, bundled on their own */
// new Worker(path) needs a file on disk, and the exe has none: each worker is
// bundled by itself and embedded as an asset; its pool starts it from that
// source with eval: true (lib/flow/pool.js). Keys are not under css/,
// player-lib/ or images/, so the asset route never serves them.
step('bundle worker threads (embedded)');
try {
  const esbuild = require(path.join(NM, 'esbuild'));
  for (const [key, entry] of [['flow-worker.js', 'lib/flow/worker.js'], ['peoplepack-worker.js', 'lib/peoplepack/worker.js']]) {
    const out = path.join(BUILD, 'workers', key);
    const r = esbuild.buildSync({
      absWorkingDir: REPO,
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      outfile: out,
      external: ['better-sqlite3', 'better-sqlite3-multiple-ciphers', 'onnxruntime-node', 'onnxruntime-common'],
      minify: true,
      sourcemap: false,
      logLevel: 'warning',
    });
    if (r.errors && r.errors.length) die('esbuild reported errors for ' + entry);
    seaAssets[key] = path.join('workers', key);
    console.log(`${key}: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
  }
} catch (e) { die('bundle worker threads', e); }

/* 4 ── SEA blob (bundle + embedded assets) */
step('SEA blob');
try {
  fs.writeFileSync(path.join(BUILD, 'sea-config.json'), JSON.stringify({
    main: 'bundle.js',
    output: 'sea-prep.blob',
    disableExperimentalSEAWarning: true,
    assets: seaAssets,
  }, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: BUILD, stdio: 'inherit' });
} catch (e) { die('sea blob', e); }

/* 5 ── copy node.exe + inject */
step(`assemble ${EXE_NAME} (copy node + postject inject)`);
const EXE = path.join(OUT, EXE_NAME);
try {
  fs.copyFileSync(process.execPath, EXE);
  // copyFileSync keeps the mode on Linux, but a node from a read-only or
  // oddly-permissioned install can be 0555/0700: make it writable for the
  // inject, then 755 so anyone who extracts the tarball can run it.
  if (!IS_WIN) fs.chmodSync(EXE, 0o755);
  const postject = path.join(NM, '.bin', process.platform === 'win32' ? 'postject.cmd' : 'postject');
  execFileSync(postject, [EXE, 'NODE_SEA_BLOB', path.join(BUILD, 'sea-prep.blob'),
    '--sentinel-fuse', SENTINEL, '--overwrite'],
    { stdio: 'inherit', shell: process.platform === 'win32' });
  if (!IS_WIN) fs.chmodSync(EXE, 0o755);
} catch (e) { die('inject', e); }

/* 6 ── runtime native sidecar */
step('runtime/node_modules (native SQLite)');
try {
  for (const pkg of RUNTIME_PKGS) {
    fs.cpSync(path.join(NM, pkg), path.join(OUT, 'runtime', 'node_modules', pkg), { recursive: true });
  }
  console.log('copied: ' + RUNTIME_PKGS.join(', '));
  let bytes = 0;
  for (const [pkg, files] of Object.entries(ONNX_FILES)) {
    for (const rel of files) {
      const src = path.join(NM, pkg, rel);
      const dst = path.join(OUT, 'runtime', 'node_modules', pkg, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true, filter: (f) => !/\.(map|d\.ts)$/.test(f) });
    }
  }
  const du = (d) => fs.readdirSync(d, { withFileTypes: true })
    .reduce((n, e) => n + (e.isDirectory() ? du(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  for (const pkg of Object.keys(ONNX_FILES)) bytes += du(path.join(OUT, 'runtime', 'node_modules', pkg));
  console.log('copied (trimmed): ' + Object.keys(ONNX_FILES).join(', ') + ' = ' + (bytes / 1048576).toFixed(1) + ' MB');
} catch (e) { die('runtime sidecar', e); }

/* 7 ── python sidecars (client assets are embedded — nothing loose to copy) */
step('python sidecars');
try {
  for (const p of PY_SIDECARS) {
    fs.copyFileSync(path.join(REPO, p), path.join(OUT, path.basename(p)));
    console.log('  ' + p + ' → ' + path.basename(p));
  }
} catch (e) { die('sidecars', e); }

/* 7b ── the 7-Zip program (Share privately): shipped, never downloaded */
if (SEVENZIP) {
  step(`${SEVENZIP.appDir}/${SEVENZIP.file}`);
  try {
    const dir = path.join(OUT, SEVENZIP.appDir);
    fs.mkdirSync(dir, { recursive: true });
    const dst = path.join(dir, SEVENZIP.file);
    fs.copyFileSync(path.join(SEVENZIP.src, SEVENZIP.file), dst);
    fs.copyFileSync(path.join(SEVENZIP.src, 'License.txt'), path.join(dir, 'License.txt'));
    if (!IS_WIN) fs.chmodSync(dst, 0o755);   // tar keeps it
    // The copy is the checked file, and it starts on this machine.
    const vendor7z = require('./vendor-7zip');
    if (vendor7z.sha256File(dst) !== SEVENZIP.sha256) die('the copied 7-Zip program does not match its checked source');
    const banner = execFileSync(dst, [], { windowsHide: true, timeout: 30000 }).toString('utf8');
    const m = /7-Zip[^\r\n]*?\d+\.\d+[^\r\n]*/.exec(banner);
    if (!m) die('the shipped 7-Zip program did not print its banner');
    console.log('  ' + m[0].trim());
  } catch (e) { die('7-Zip program', e); }
}

/* 8 ── docs + license (readable next to the exe) */
step('docs (SETUP.md, LICENSE, THIRD-PARTY.txt)');
try {
  for (const d of DOCS) {
    fs.copyFileSync(path.join(REPO, d), path.join(OUT, d));
    console.log('  ' + d);
  }
  // The third-party notices (hls.js, 7-Zip) next to the program as well as
  // embedded with the viewer files.
  fs.copyFileSync(path.join(REPO, 'player-lib', 'THIRD-PARTY.txt'), path.join(OUT, 'THIRD-PARTY.txt'));
  console.log('  THIRD-PARTY.txt');
} catch (e) { die('docs', e); }

/* 9 ── README */
step('README.txt');
const version = require(path.join(REPO, 'package.json')).version;
if (IS_WIN) fs.writeFileSync(path.join(OUT, 'README.txt'), `Vault v${version} — portable build
================================${'='.repeat(String(version).length)}

Double-click Vault.exe to start. A console window opens (that's the server —
closing it stops Vault and locks the library), and the viewer opens in your
default browser at http://127.0.0.1:8765, or whatever port you set in Settings.

Everything Vault creates (library database, thumbnails, trash, models, …)
lives HERE, next to Vault.exe. Move or copy this whole folder anywhere —
nothing is installed elsewhere on the system.

On first launch Vault offers to set a password. It's optional and it
encrypts the library database — there is NO recovery if you lose it.

Optional flags:  Vault.exe --no-gamify  turn the Obsession tracker off
                                        entirely (it is on by default)
                 Vault.exe --no-browser start the server without opening a tab
                 Vault.exe wizard       interactive scan setup
                 Vault.exe status       library stats in the console

External tools:
  - ffmpeg / ffprobe        — thumbnails, duration, beat bar, subtitles,
                              Music ID. When missing, the viewer shows a
                              ⬇ Download banner: one click puts them next to
                              Vault.exe, no restart. A PATH install works too
  - fpcalc (Chromaprint)    — Music ID fingerprinting. Same ⬇ banner
  - LM Studio (or Ollama)   — AI scanning & semantic search. Separate install
  - python + faster-whisper — transcription & subtitles. Separate install
  - 7-Zip                     Share privately. Included in the 7-Zip folder,
                              nothing to install

Full guide, model recommendations and every setting: SETUP.md (in this folder).
Licenses of the parts Vault includes (7-Zip, hls.js): THIRD-PARTY.txt.

This build is unsigned; Windows SmartScreen may warn on first run
("More info" → "Run anyway").
`);
else fs.writeFileSync(path.join(OUT, 'README.txt'), linuxReadme(version));

/* 9b ── Linux: the tarball (tar keeps the exec bit; a zip does not) */
const TARBALL = IS_WIN ? null : path.join(REPO, 'dist', `Vault-v${version}-${process.platform}-${process.arch}.tar.gz`);
if (TARBALL) {
  step(path.basename(TARBALL));
  try {
    fs.rmSync(TARBALL, { force: true });
    // -C dist Vault: one top-level Vault/ folder, so extracting never spills
    // files into the current folder. --owner/--group 0: no build-machine user
    // names in the archive.
    execFileSync('tar', ['--owner=0', '--group=0', '-czf', TARBALL, '-C', path.dirname(OUT), path.basename(OUT)], { stdio: 'inherit' });
    console.log(`${path.relative(REPO, TARBALL)}: ${(fs.statSync(TARBALL).size / 1048576).toFixed(1)} MB`);
  } catch (e) { die('tarball', e); }
}

/* 10 ── summary */
step('done');
const size = (fs.statSync(EXE).size / (1024 * 1024)).toFixed(1);
console.log(`dist/Vault/${EXE_NAME} — ${size} MB, built in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(IS_WIN
  ? 'Run it:  dist\\Vault\\Vault.exe   (test OUTSIDE the repo tree for true isolation)'
  : 'Run it:  dist/Vault/Vault   (test OUTSIDE the repo tree for true isolation)');

/** README.txt for the Linux folder. Plain words, no Windows steps. */
function linuxReadme(v) {
  const title = `Vault v${v} for Linux, portable build`;
  return `${title}
${'='.repeat(title.length)}

To start Vault, open a terminal in this folder and run:

    ./Vault

The terminal window is the server: closing it (or Ctrl+C) stops Vault and
locks the library. The viewer opens in your default browser at
http://127.0.0.1:8765, or whatever port you set in Settings. If no browser
opens, open that address yourself.

If you get "Permission denied", the file lost its run permission (this
happens when it is copied through a zip or a Windows drive). Fix it with:

    chmod +x Vault

Everything Vault creates (library database, thumbnails, trash, models)
lives HERE, next to the Vault program. Move or copy this whole folder
anywhere. Nothing is installed elsewhere on the system. Keep it on a Linux
file system (ext4, btrfs, xfs): on an NTFS or exFAT drive the run permission
may not stick.

On first launch Vault offers to set a password. It is optional and it
encrypts the library database. There is NO recovery if you lose it.

Optional flags:  ./Vault --no-gamify   turn the Obsession tracker off
                                       entirely (it is on by default)
                 ./Vault --no-browser  start the server without opening a tab
                 ./Vault wizard        interactive scan setup
                 ./Vault status        library stats in the terminal
                 ./Vault migrate       move a library's paths (for example a
                                       library brought over from Windows);
                                       see SETUP.md

Programs Vault uses:
  - ffmpeg / ffprobe         thumbnails, video length, beat bar, subtitles,
                             Music ID. Optional to install yourself: when
                             they are missing, the viewer shows a Download
                             button that puts them next to Vault, no restart.
                             Or use your distro's package:
                               Ubuntu, Debian, Mint:  sudo apt install ffmpeg
                               Fedora:                sudo dnf install ffmpeg-free
                               Arch:                  sudo pacman -S ffmpeg
  - fpcalc (Chromaprint)     Music ID. Same Download button, or
                             sudo apt install libchromaprint-tools
  - mpv                      Stage (the full-screen player window). Install
                             it from your distro, Vault does not download it:
                               sudo apt install mpv   (Fedora: sudo dnf install mpv,
                               Arch: sudo pacman -S mpv)
                             The Flatpak mpv runs in a sandbox and cannot be
                             started by Vault; use the distro package.
  - LM Studio (or Ollama)    AI scanning and semantic search. Separate install
  - python3 + faster-whisper transcription and subtitles. Separate install,
                             see SETUP.md
  - 7-Zip                    Share privately. Included in the 7-Zip folder,
                             nothing to install

Stage on Wayland (the default on Ubuntu and Fedora): Vault opens the mpv
Stage through XWayland, so it opens where you left it and comes to the
front, with nothing to set up. If the Stage window does not show up or
misbehaves, turn off Settings > Stage > "Use XWayland for the Stage window".
On a Wayland desktop without XWayland, Stage works but the desktop may
ignore where it should open. Basic Stage (picture-in-picture in the
browser) works on both.

Watching big folders: Linux limits how many folders one program can watch.
If Vault says the limit is reached, raise it with:

    echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/90-vault.conf
    sudo sysctl --system

Full guide, model recommendations and every setting: SETUP.md (in this folder).
Licenses of the parts Vault includes (7-Zip, hls.js): THIRD-PARTY.txt.
`;
}
