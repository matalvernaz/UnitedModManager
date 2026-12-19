// Install engine tests: a fake network and fake installer, real files in a temp folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { buildInstallPlan, executeInstall, buildRemovePlan, executeRemove } = require('../dist/install/engine.js');
const { expandInstallPath, globToRegExp } = require('../dist/install/paths.js');
const { computeStatus } = require('../dist/updates.js');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'umm-inst-'));
const zipOf = (files) => {
  const z = new AdmZip();
  for (const [name, text] of Object.entries(files)) z.addFile(name, Buffer.from(text));
  return z.toBuffer();
};

/** Builds a stored (uncompressed) zip byte by byte, so entry names are exactly what we say, even "../x". */
function rawZip(entries) {
  const zlib = require('node:zlib');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name);
    const d = Buffer.from(data);
    const crc = zlib.crc32(d);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, d);
    centrals.push(ch, n);
    offset += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A world with one game folder, a fake web and a recording installer. */
function world(opts = {}) {
  const root = tmp();
  const game = path.join(root, 'Game');
  fs.mkdirSync(path.join(game, 'Mods'), { recursive: true });
  const web = new Map(); // url -> Buffer
  const opened = [];
  const ran = [];
  const manifests = {};
  const releases = {};
  const deps = {
    env: { platform: 'windows', home: path.join(root, 'home'), appData: path.join(root, 'home', 'AppData', 'Roaming'), localAppData: path.join(root, 'home', 'AppData', 'Local'), documents: path.join(root, 'home', 'Documents') },
    platform: 'windows',
    downloadsDir: path.join(root, 'downloads'),
    backupsDir: path.join(root, 'backups'),
    tempDir: path.join(root, 'scratch'),
    fetch: async (url) => {
      const body = web.get(String(url));
      if (!body) return new Response('not found', { status: 404 });
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
    },
    catalog: {
      manifest: (id) => manifests[id] ?? null,
      release: async (m) => {
        if (!releases[m.id]) throw new Error('no release');
        return releases[m.id];
      },
    },
    openExternal: async (u) => void opened.push(u),
    runInstaller: async (file, args) => {
      ran.push({ file, args, content: fs.readFileSync(file) });
      return opts.runResult ?? { exitCode: 0, launchedOnly: false };
    },
    now: () => new Date('2026-01-02T03:04:05Z'),
  };
  const input = (modId, methodId, extra = {}) => ({ modId, methodId, gameId: 'g', gameName: 'Game', gamePath: game, ...extra });
  const addRelease = (modId, tag, assets) => {
    releases[modId] = { info: { modId, tag, version: tag.replace(/^v/, ''), date: '2026-01-01T00:00:00Z', url: 'x' }, assets };
  };
  return { root, game, web, opened, ran, manifests, deps, input, addRelease };
}

const baseManifest = (over) => ({
  id: 'mod-a', name: 'Mod A', summary: 's', authors: ['x'], game: { id: 'g', name: 'Game' }, platforms: ['windows', 'macos'],
  source: { type: 'github', repo: 'o/r' }, updates: { strategy: 'release-tag' }, methods: [], ...over,
});
const asset = (name, buf, extra = {}) => ({ name, size: buf.length, url: `https://dl.test/${name}`, updatedAt: '2026-01-01T00:00:00Z', ...extra });

test('installs a zip into Mods, verified by GitHub digest, and records what it created', async () => {
  const w = world();
  const zip = zipOf({ 'ModFolder/About/About.xml': '<a/>', 'ModFolder/readme.txt': 'hi' });
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', 'v1.2.0', [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'manual', label: 'Manual', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}/Mods' }] }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'manual'), w.deps, []);
  const progress = [];
  const res = await executeInstall(plan, new Set(), w.deps, (p) => progress.push(p));
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.readFileSync(path.join(w.game, 'Mods', 'ModFolder', 'About', 'About.xml'), 'utf8'), '<a/>');
  assert.equal(res.records.length, 1);
  assert.deepEqual(res.records[0].extracted, [{ baseDir: path.join(w.game, 'Mods'), roots: ['ModFolder'] }]);
  assert.equal(res.records[0].version, '1.2.0');
  assert.ok(progress.length >= 2, 'progress is reported');
  assert.equal(fs.existsSync(path.join(w.deps.downloadsDir, 'mod-a', 'Mod.zip')), false, 'archive is cleaned up');
});

test('a download that does not match its hash is deleted and nothing is installed', async () => {
  const w = world();
  const good = zipOf({ 'ModFolder/a.txt': 'good' });
  const evil = zipOf({ 'ModFolder/a.txt': 'tampered' });
  w.web.set('https://dl.test/Mod.zip', evil); // server serves something other than what the hash describes
  w.addRelease('mod-a', 'v1', [asset('Mod.zip', good, { digest: `sha256:${sha(good)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}/Mods' }] }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.match(res.message, /hash/);
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'ModFolder')), false);
  assert.equal(fs.existsSync(path.join(w.deps.downloadsDir, 'mod-a', 'Mod.zip')), false, 'bad file deleted');
  assert.equal(res.records, undefined);
});

test('an existing folder with the same name is moved to backups, not overwritten in place', async () => {
  const w = world();
  fs.mkdirSync(path.join(w.game, 'Mods', 'ModFolder'));
  fs.writeFileSync(path.join(w.game, 'Mods', 'ModFolder', 'old.txt'), 'old');
  const zip = zipOf({ 'ModFolder/new.txt': 'new' });
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', 'v1', [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}/Mods' }] }],
  });
  const res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'ModFolder', 'old.txt')), false);
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'ModFolder', 'new.txt')), true);
  const backups = fs.readdirSync(w.deps.backupsDir);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(w.deps.backupsDir, backups[0], 'ModFolder', 'old.txt'), 'utf8'), 'old');
});

const mergeManifest = (extraSteps = []) =>
  baseManifest({
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}', merge: true }, ...extraSteps] }],
  });
const publish = (w, zip, tag = 'v1') => {
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', tag, [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
};

test('merge: unpacking into shared folders adds the files and backs up only what it replaces', async () => {
  const w = world();
  // The player already has BepInEx with their settings and another mod, and an older loader file.
  fs.mkdirSync(path.join(w.game, 'BepInEx', 'config'), { recursive: true });
  fs.mkdirSync(path.join(w.game, 'BepInEx', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(w.game, 'BepInEx', 'config', 'mod.cfg'), 'my settings');
  fs.writeFileSync(path.join(w.game, 'BepInEx', 'plugins', 'Other.dll'), 'another mod');
  fs.writeFileSync(path.join(w.game, 'winhttp.dll'), 'old loader');
  publish(w, zipOf({ 'BepInEx/plugins/Mod.dll': 'mod v1', 'winhttp.dll': 'new loader' }));
  w.manifests['mod-a'] = mergeManifest();

  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.match(plan.steps[1].text, /adding its files to the folders already there\. Only files it replaces are backed up first$/);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  const read = (...p) => fs.readFileSync(path.join(w.game, ...p), 'utf8');
  assert.equal(read('BepInEx', 'config', 'mod.cfg'), 'my settings');
  assert.equal(read('BepInEx', 'plugins', 'Other.dll'), 'another mod');
  assert.equal(read('BepInEx', 'plugins', 'Mod.dll'), 'mod v1');
  assert.equal(read('winhttp.dll'), 'new loader');
  // Only the replaced file went to backup, at its own place in the backup folder.
  const backups = fs.readdirSync(w.deps.backupsDir);
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(w.deps.backupsDir, backups[0])), ['winhttp.dll']);
  assert.equal(fs.readFileSync(path.join(w.deps.backupsDir, backups[0], 'winhttp.dll'), 'utf8'), 'old loader');
  // The mod owns what it created. The loader file was already there, so removing the mod leaves it.
  const [group] = res.records[0].extracted;
  assert.deepEqual(group.files, ['BepInEx/plugins/Mod.dll']);
  assert.deepEqual([...group.roots].sort(), ['BepInEx', 'winhttp.dll']);
});

test('merge: an update keeps the player\'s files and takes out what the earlier version added that this one does not have', async () => {
  const w = world();
  w.manifests['mod-a'] = mergeManifest();
  const install = async (zip, tag, records) => {
    publish(w, zip, tag);
    const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, records);
    const res = await executeInstall(plan, new Set(), w.deps, () => {});
    assert.equal(res.ok, true, res.message);
    return { plan, res };
  };
  const first = await install(zipOf({ 'BepInEx/plugins/Mod.dll': 'mod v1', 'BepInEx/plugins/ModData/old.txt': 'only in v1', 'winhttp.dll': 'loader' }), 'v1', []);
  // A fresh install owns everything it brought, the loader included.
  assert.deepEqual([...first.res.records[0].extracted[0].files].sort(), ['BepInEx/plugins/Mod.dll', 'BepInEx/plugins/ModData/old.txt', 'winhttp.dll']);
  // The game writes the mod's settings, and the player adds another mod.
  fs.mkdirSync(path.join(w.game, 'BepInEx', 'config'), { recursive: true });
  fs.writeFileSync(path.join(w.game, 'BepInEx', 'config', 'mod.cfg'), 'my settings');
  fs.writeFileSync(path.join(w.game, 'BepInEx', 'plugins', 'Other.dll'), 'another mod');

  const second = await install(zipOf({ 'BepInEx/plugins/Mod.dll': 'mod v2', 'winhttp.dll': 'loader' }), 'v2', first.res.records);
  assert.match(second.plan.steps[1].text, /that this one no longer includes are moved to a backup too$/);
  const has = (...p) => fs.existsSync(path.join(w.game, ...p));
  assert.equal(fs.readFileSync(path.join(w.game, 'BepInEx', 'config', 'mod.cfg'), 'utf8'), 'my settings');
  assert.equal(has('BepInEx', 'plugins', 'Other.dll'), true);
  assert.equal(fs.readFileSync(path.join(w.game, 'BepInEx', 'plugins', 'Mod.dll'), 'utf8'), 'mod v2');
  assert.equal(has('BepInEx', 'plugins', 'ModData', 'old.txt'), false);
  assert.equal(has('BepInEx', 'plugins', 'ModData'), false, 'the folder it left empty is tidied away');
  assert.ok(second.res.notes.some((n) => /^1 file from the earlier version was no longer needed/.test(n)), second.res.notes.join(' | '));
  // Its own files from before stay its own, although they were already there this time.
  assert.deepEqual([...second.res.records[0].extracted[0].files].sort(), ['BepInEx/plugins/Mod.dll', 'winhttp.dll']);
});

test('merge: only a script that was just unpacked can run, never one already in the shared folder', async () => {
  const w = world();
  fs.mkdirSync(path.join(w.game, 'Shared'), { recursive: true });
  fs.writeFileSync(path.join(w.game, 'Shared', 'old.bat'), 'already here');
  publish(w, zipOf({ 'Shared/setup.bat': 'from the archive' }));

  w.manifests['mod-a'] = mergeManifest([{ type: 'run', path: '{game}/Shared/old.bat' }]);
  const refused = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(refused.ok, false);
  assert.match(refused.message, /not one of the files that were just unpacked/);
  assert.equal(w.ran.length, 0);

  w.manifests['mod-a'] = mergeManifest([{ type: 'run', path: '{game}/Shared/setup.bat' }]);
  const res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran.length, 1);
  assert.equal(w.ran[0].content.toString(), 'from the archive');
});

test('a zip with paths that climb out of the target is rejected before anything is written', async () => {
  const w = world();
  const zip = rawZip([{ name: 'ModFolder/ok.txt', data: 'ok' }, { name: '../evil.txt', data: 'evil' }]);
  assert.ok(new AdmZip(zip).getEntries().some((e) => e.entryName.includes('..')), 'fixture really contains a ".." path');
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', 'v1', [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}/Mods' }] }],
  });
  const res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.match(res.message, /unsafe/);
  assert.equal(fs.existsSync(path.join(w.game, 'evil.txt')), false);
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'ModFolder', 'ok.txt')), false, 'nothing partial is left behind');
});

test('replacing an existing file needs confirmation, backs the old one up, and refuses without it', async () => {
  const w = world();
  const target = path.join(w.deps.env.home, 'AppData', 'LocalLow', 'Studio', 'Config', 'ModsConfig.xml');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'MY MOD LIST');
  w.web.set('https://site.test/ModsConfig.xml', Buffer.from('NEW LIST'));
  w.manifests['mod-a'] = baseManifest({
    source: { type: 'workshop', itemId: '1' }, updates: { strategy: 'external' },
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'open', url: 'steam://url/CommunityFilePage/1' }] }],
    afterInstall: [{ type: 'copy', from: { url: 'https://site.test/ModsConfig.xml' }, to: '{locallow}/Studio/Config/ModsConfig.xml', backup: true, ifExists: 'ask' }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.equal(plan.confirmations.length, 1);
  assert.match(plan.confirmations[0].text, /ModsConfig\.xml/);

  const refused = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(refused.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'MY MOD LIST', 'untouched without confirmation');
  assert.deepEqual(w.opened, [], 'nothing at all ran');

  const ok = await executeInstall(plan, new Set([plan.confirmations[0].id]), w.deps, () => {});
  assert.equal(ok.ok, true, ok.message);
  assert.equal(fs.readFileSync(target, 'utf8'), 'NEW LIST');
  const backups = fs.readdirSync(w.deps.backupsDir);
  assert.equal(fs.readFileSync(path.join(w.deps.backupsDir, backups[0], 'ModsConfig.xml'), 'utf8'), 'MY MOD LIST');
  assert.equal(w.opened.length, 1, 'the Workshop page was opened');
  assert.equal(ok.records.length, 0, 'a Workshop install cannot be tracked, so no record');
});

test('copying to a new location needs no confirmation and creates missing folders', async () => {
  const w = world();
  w.web.set('https://site.test/x.xml', Buffer.from('X'));
  w.manifests['mod-a'] = baseManifest({
    source: { type: 'workshop', itemId: '1' }, updates: { strategy: 'external' },
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'copy', from: { url: 'https://site.test/x.xml' }, to: '{game}/Config/x.xml', backup: true }] }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.equal(plan.confirmations.length, 0);
  assert.equal((await executeInstall(plan, new Set(), w.deps, () => {})).ok, true);
  assert.equal(fs.readFileSync(path.join(w.game, 'Config', 'x.xml'), 'utf8'), 'X');
});

test('runs a downloaded installer after verifying the hash file, and records its hash', async () => {
  const w = world();
  const exe = Buffer.from('MZ fake installer');
  w.web.set('https://dl.test/inst.exe', exe);
  w.web.set('https://dl.test/inst.exe.sha256', Buffer.from(`${sha(exe)}  inst.exe\n`));
  w.addRelease('mod-a', 'v2.3.0+mc1', [asset('inst.exe', exe), asset('inst.exe.sha256', Buffer.from('x'))]);
  w.manifests['mod-a'] = baseManifest({
    updates: { strategy: 'asset-changed', asset: 'inst.exe', selfUpdating: true },
    methods: [{ id: 'installer', label: 'I', steps: [{ type: 'download', asset: 'inst.exe', sha256Asset: 'inst.exe.sha256' }, { type: 'run', file: 'inst.exe', interactive: true }] }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'installer'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran.length, 1);
  assert.deepEqual(w.ran[0].content, exe, 'the verified file is the one that ran');
  assert.equal(res.records[0].assetHash, sha(exe));
  assert.equal(res.records[0].assetName, 'inst.exe');
  assert.equal(fs.existsSync(path.join(w.deps.downloadsDir, 'mod-a', 'inst.exe')), true, 'installer is kept so it can be re-run');
});

test('a hash file that disagrees stops the installer from running', async () => {
  const w = world();
  const exe = Buffer.from('MZ real');
  w.web.set('https://dl.test/inst.exe', exe);
  w.web.set('https://dl.test/inst.exe.sha256', Buffer.from(`${'0'.repeat(64)}  inst.exe\n`));
  w.addRelease('mod-a', 'v1', [asset('inst.exe', exe), asset('inst.exe.sha256', Buffer.from('x'))]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'i', label: 'I', steps: [{ type: 'download', asset: 'inst.exe', sha256Asset: 'inst.exe.sha256' }, { type: 'run', file: 'inst.exe' }] }],
  });
  const res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'i'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.equal(w.ran.length, 0, 'the installer must never run');
});

/** A mod whose zip contains an install script: unpack it, then run the script. */
function scriptWorld(runResult, scriptPath = '{game}/Mods/Mod/install.bat', files) {
  const w = world({ runResult });
  const zip = zipOf(files ?? { 'Mod/install.bat': '@echo off\r\nexit /b 0\r\n', 'Mod/data.txt': 'payload' });
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', 'v1.0.0', [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'm', label: 'M', steps: [
      { type: 'download', asset: 'Mod.zip', githubDigest: true },
      { type: 'extract', to: '{game}/Mods' },
      { type: 'run', path: scriptPath, interactive: true },
    ] }],
  });
  return w;
}

test('a script from an unpacked archive is run after unpacking, and what it unpacked is recorded', async () => {
  const w = scriptWorld();
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.match(plan.steps[2].text, /Run the script install\.bat from .*Mod\b/);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran.length, 1);
  assert.equal(w.ran[0].file, path.join(w.game, 'Mods', 'Mod', 'install.bat'));
  assert.equal(w.ran[0].content.toString(), '@echo off\r\nexit /b 0\r\n', 'it ran the unpacked copy, which existed when it started');
  assert.deepEqual(res.records[0].extracted, [{ baseDir: path.join(w.game, 'Mods'), roots: ['Mod'] }], 'so it can be removed later');
});

test('unpacking into {temp} runs the script, records nothing to remove, and deletes the scratch folder', async () => {
  const w = scriptWorld(undefined, '{temp}/Mod/install.bat');
  w.manifests['mod-a'].methods[0].steps[1].to = '{temp}';
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.match(plan.steps[1].text, /temporary folder/);
  assert.match(plan.steps[2].text, /from the temporary folder/);
  assert.equal(fs.existsSync(plan.tempRoot), false, 'planning makes nothing on disk');
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran[0].file, path.join(plan.tempRoot, 'Mod', 'install.bat'));
  assert.equal(fs.existsSync(plan.tempRoot), false, 'scratch folder is gone');
  assert.deepEqual(res.records[0].extracted, [], 'nothing of the unpack is left to remove later');
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'Mod')), false, 'the game folder is untouched');
});

test('the {temp} scratch folder is also deleted when the script fails', async () => {
  const w = scriptWorld({ exitCode: 3, launchedOnly: false }, '{temp}/Mod/install.bat');
  w.manifests['mod-a'].methods[0].steps[1].to = '{temp}';
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.equal(fs.existsSync(plan.tempRoot), false);
});

test('an installer we could only launch keeps its {temp} folder, and says so', async () => {
  const w = scriptWorld({ exitCode: null, launchedOnly: true }, '{temp}/Mod/install.bat');
  w.manifests['mod-a'].methods[0].steps[1].to = '{temp}';
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.existsSync(plan.tempRoot), true, 'it may still be running from there');
  assert.ok(res.notes.some((x) => x.includes(plan.tempRoot)));
});

test('{temp} is not available outside unpack and run steps', async () => {
  const w = world();
  w.manifests['mod-a'] = baseManifest({
    source: { type: 'workshop', itemId: '1' }, updates: { strategy: 'external' },
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'copy', from: { url: 'https://site.test/x.xml' }, to: '{temp}/x.xml', backup: true }] }],
  });
  w.web.set('https://site.test/x.xml', Buffer.from('X'));
  // the schema keeps this out of the catalog; the engine refuses it too
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), /\{temp\} can only be used/);
});

test('a script that fails is reported as a script, and nothing is recorded', async () => {
  let w = scriptWorld({ exitCode: 5, launchedOnly: false });
  let res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.match(res.message, /The script closed with code 5/);
  assert.equal(res.records, undefined);

  w = scriptWorld({ exitCode: null, launchedOnly: false });
  res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.match(res.message, /script window was closed before it finished/);
});

test('a script path that is inside the unpack folder but NOT part of the archive is never run', async () => {
  // Something already on the computer at a path the manifest names must not be run just because it is nearby.
  const w = scriptWorld(undefined, '{game}/Mods/Other/old.bat');
  fs.mkdirSync(path.join(w.game, 'Mods', 'Other'), { recursive: true });
  fs.writeFileSync(path.join(w.game, 'Mods', 'Other', 'old.bat'), 'echo pre-existing');
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.match(res.message, /not one of the files that were just unpacked/);
  assert.equal(w.ran.length, 0, 'the pre-existing script must not run');
});

test('a script listed in the archive but missing from it fails safely instead of running something else', async () => {
  const w = scriptWorld(undefined, '{game}/Mods/Mod/missing.bat');
  const res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.equal(w.ran.length, 0);
});

test('unsafe run paths are refused when the plan is made', async () => {
  const cases = [
    ['{game}/elsewhere/install.bat', /not inside a folder that is unpacked earlier/],
    ['{game}/Mods/Mod/readme.txt', /only \.exe, \.bat, \.cmd and \.ps1/],
    ['{game}/Mods/Mod/run.vbs', /only \.exe, \.bat, \.cmd and \.ps1/],
    ['{game}/Mods/Mod/*.bat', /only \.exe, \.bat, \.cmd and \.ps1.*wildcards/],
    ['{game}/Mods/../install.bat', /outside|not inside/],
    ['{home}/install.bat', /not inside a folder that is unpacked earlier/],
  ];
  for (const [p, expected] of cases) {
    const w = scriptWorld(undefined, p);
    await assert.rejects(buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), expected, p);
  }
  const both = scriptWorld();
  both.manifests['mod-a'].methods[0].steps[2].file = 'Mod.zip';
  await assert.rejects(buildInstallPlan(both.input('mod-a', 'm'), both.deps, []), /either "file" or "path"/);
});

test('a script cannot be run before anything is unpacked', async () => {
  const w = scriptWorld();
  w.manifests['mod-a'].methods[0].steps.splice(1, 1); // drop the unpack step
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), /not inside a folder that is unpacked earlier/);
});

test('a failing installer is reported and not recorded; a shell-launched one is recorded as launched only', async () => {
  const exe = Buffer.from('MZ');
  const setup = (runResult) => {
    const w = world({ runResult });
    w.web.set('https://dl.test/inst.exe', exe);
    w.addRelease('mod-a', 'v1', [asset('inst.exe', exe, { digest: `sha256:${sha(exe)}` })]);
    w.manifests['mod-a'] = baseManifest({
      methods: [{ id: 'i', label: 'I', steps: [{ type: 'download', asset: 'inst.exe', githubDigest: true }, { type: 'run', file: 'inst.exe' }] }],
    });
    return w;
  };
  let w = setup({ exitCode: 5, launchedOnly: false });
  let res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'i'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, false);
  assert.match(res.message, /code 5/);
  assert.equal(res.records, undefined);

  w = setup({ exitCode: null, launchedOnly: true });
  res = await executeInstall(await buildInstallPlan(w.input('mod-a', 'i'), w.deps, []), new Set(), w.deps, () => {});
  assert.equal(res.ok, true);
  assert.equal(res.records[0].launchedOnly, true);
  assert.ok(res.notes.some((n) => /Finish it/.test(n)));
});

test('dependencies are installed first, and skipped when already installed', async () => {
  const w = world();
  const dz = zipOf({ 'Dep/a.txt': 'd' });
  const mz = zipOf({ 'Main/a.txt': 'm' });
  w.web.set('https://dl.test/Dep.zip', dz);
  w.web.set('https://dl.test/Main.zip', mz);
  w.addRelease('dep', 'v9', [asset('Dep.zip', dz, { digest: `sha256:${sha(dz)}` })]);
  w.addRelease('mod-a', 'v1', [asset('Main.zip', mz, { digest: `sha256:${sha(mz)}` })]);
  const steps = (a) => [{ type: 'download', asset: a, githubDigest: true }, { type: 'extract', to: '{game}/Mods' }];
  w.manifests.dep = baseManifest({ id: 'dep', kind: 'dependency', name: 'Dep', methods: [{ id: 'manual', label: 'M', steps: steps('Dep.zip') }] });
  w.manifests['mod-a'] = baseManifest({ dependencies: [{ id: 'dep' }], methods: [{ id: 'manual', label: 'M', steps: steps('Main.zip') }] });

  const plan = await buildInstallPlan(w.input('mod-a', 'manual'), w.deps, []);
  assert.deepEqual(plan.steps.map((s) => s.modId), ['dep', 'dep', 'mod-a', 'mod-a']);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.deepEqual(res.records.map((r) => r.modId).sort(), ['dep', 'mod-a']);

  const again = await buildInstallPlan(w.input('mod-a', 'manual'), w.deps, res.records);
  assert.deepEqual(again.steps.map((s) => s.modId), ['mod-a', 'mod-a'], 'installed dependency is not repeated');
});

test('the manifest\'s "things to know" show up as warnings on the plan', async () => {
  const w = world();
  w.manifests['mod-a'] = baseManifest({
    source: { type: 'workshop', itemId: '1' }, updates: { strategy: 'external' },
    methods: [{ id: 'm', label: 'M', steps: [{ type: 'note', text: 'hello' }] }],
    conflicts: [{ note: 'A leftover copy loads twice.' }],
  });
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.ok(plan.warnings.includes('A leftover copy loads twice.'));
});

test('steps are chosen by platform and game version, and a needed version must be given', async () => {
  const w = world();
  w.manifests['mod-a'] = baseManifest({
    source: { type: 'workshop', itemId: '1' }, updates: { strategy: 'external' }, gameVersions: ['1.6', '1.7'],
    methods: [{ id: 'm', label: 'M', steps: [
      { type: 'note', text: 'for 1.6', when: { version: '1.6' } },
      { type: 'note', text: 'for 1.7', when: { version: '1.7' } },
      { type: 'note', text: 'mac only', when: { platform: 'macos' } },
      { type: 'note', text: 'always' },
    ] }],
  });
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'm'), w.deps, []), /Choose which game version/);
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'm', { gameVersion: '9.9' }), w.deps, []), /does not support/);
  const plan = await buildInstallPlan(w.input('mod-a', 'm', { gameVersion: '1.7' }), w.deps, []);
  assert.deepEqual(plan.notes, ['for 1.7', 'always']);
});

test('removing moves exactly the recorded folders to backup and nothing else', async () => {
  const w = world();
  const mods = path.join(w.game, 'Mods');
  fs.mkdirSync(path.join(mods, 'Mine'), { recursive: true });
  fs.writeFileSync(path.join(mods, 'Mine', 'a.txt'), 'a');
  fs.mkdirSync(path.join(mods, 'Other'));
  const record = { modId: 'mod-a', gameId: 'g', methodId: 'm', version: '1', installedAt: 'x', extracted: [{ baseDir: mods, roots: ['Mine'] }] };
  const manifest = baseManifest({}); // no uninstall list: falls back to what we recorded
  const input = (rec) => ({ manifest, record: rec, gameId: 'g', gameName: 'Game', gamePath: w.game });
  const res = await executeRemove(buildRemovePlan(input(record), w.deps), w.deps);
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(mods, 'Mine')), false);
  assert.equal(fs.existsSync(path.join(mods, 'Other')), true);
  assert.deepEqual(res.removed, { modId: 'mod-a', gameId: 'g' });
  for (const bad of ['..', '../Other', 'a/b', '', '.']) {
    assert.throws(() => buildRemovePlan(input({ ...record, extracted: [{ baseDir: mods, roots: [bad] }] }), w.deps), /damaged/, `root "${bad}" refused`);
  }
});

test('removing a merged install moves only its own files, and folders they leave empty are tidied away', async () => {
  const w = world();
  const g = w.game;
  fs.mkdirSync(path.join(g, 'BepInEx', 'plugins', 'ModData'), { recursive: true });
  fs.mkdirSync(path.join(g, 'BepInEx', 'config'), { recursive: true });
  fs.writeFileSync(path.join(g, 'BepInEx', 'plugins', 'Mod.dll'), 'mod');
  fs.writeFileSync(path.join(g, 'BepInEx', 'plugins', 'ModData', 'strings.txt'), 'strings');
  fs.writeFileSync(path.join(g, 'BepInEx', 'plugins', 'Other.dll'), 'another mod');
  fs.writeFileSync(path.join(g, 'BepInEx', 'config', 'mod.cfg'), 'my settings');
  const record = {
    modId: 'mod-a', gameId: 'g', methodId: 'm', version: '1', installedAt: 'x',
    extracted: [{ baseDir: g, roots: ['BepInEx'], files: ['BepInEx/plugins/Mod.dll', 'BepInEx/plugins/ModData/strings.txt'] }],
  };
  const manifest = baseManifest({}); // no uninstall list: falls back to what we recorded
  const input = (rec) => ({ manifest, record: rec, gameId: 'g', gameName: 'Game', gamePath: g });
  const plan = buildRemovePlan(input(record), w.deps);
  assert.equal(plan.steps.length, 1);
  assert.match(plan.steps[0].text, /^Move the 2 files Mod A added to /);
  const res = await executeRemove(plan, w.deps);
  assert.equal(res.ok, true, res.message);
  const has = (...p) => fs.existsSync(path.join(g, ...p));
  assert.equal(has('BepInEx', 'plugins', 'Mod.dll'), false);
  assert.equal(has('BepInEx', 'plugins', 'ModData'), false);
  assert.equal(has('BepInEx', 'plugins', 'Other.dll'), true);
  assert.equal(has('BepInEx', 'config', 'mod.cfg'), true);
  const [backup] = fs.readdirSync(w.deps.backupsDir);
  assert.equal(fs.readFileSync(path.join(w.deps.backupsDir, backup, 'BepInEx', 'plugins', 'ModData', 'strings.txt'), 'utf8'), 'strings');
  for (const bad of ['../x', 'a/../../b', '', '.', 'C:/Windows/x', path.join(w.root, 'elsewhere')]) {
    assert.throws(() => buildRemovePlan(input({ ...record, extracted: [{ baseDir: g, roots: ['BepInEx'], files: [bad] }] }), w.deps), /damaged/, `file "${bad}" refused`);
  }
});

/** A game laid out the way Steam does it, so {workshop} resolves. Workshop items live beside "common". */
function steamWorld() {
  const w = world();
  const steamapps = path.join(w.root, 'Steam', 'steamapps');
  const game = path.join(steamapps, 'common', 'Game');
  fs.mkdirSync(path.join(game, 'Mods'), { recursive: true });
  const workshop = (itemId) => path.join(steamapps, 'workshop', 'content', '123', itemId);
  return { ...w, game, workshop, input: (modId, methodId, extra = {}) => ({ modId, methodId, gameId: 'g', gameName: 'Game', gamePath: game, steamAppId: '123', ...extra }) };
}

test('a dependency already on the computer (Steam Workshop) is not installed again, and the plan says so', async () => {
  const w = steamWorld();
  fs.mkdirSync(w.workshop('777'), { recursive: true });
  const mz = zipOf({ 'Main/a.txt': 'm' });
  w.web.set('https://dl.test/Main.zip', mz);
  w.addRelease('mod-a', 'v1', [asset('Main.zip', mz, { digest: `sha256:${sha(mz)}` })]);
  const steps = (a) => [{ type: 'download', asset: a, githubDigest: true }, { type: 'extract', to: '{game}/Mods' }];
  w.manifests.dep = baseManifest({
    id: 'dep', kind: 'dependency', name: 'Dep',
    detect: [{ method: 'workshop', path: '{workshop}/777' }, { method: 'manual', path: '{game}/Mods/Dep' }],
    methods: [{ id: 'workshop', label: 'Steam Workshop', steps: [{ type: 'note', text: 'subscribe' }] }, { id: 'manual', label: 'Manual', steps: steps('Dep.zip') }],
  });
  w.manifests['mod-a'] = baseManifest({ dependencies: [{ id: 'dep' }], methods: [{ id: 'manual', label: 'M', steps: steps('Main.zip') }] });

  const plan = await buildInstallPlan(w.input('mod-a', 'manual'), w.deps, []);
  assert.deepEqual([...new Set(plan.steps.map((s) => s.modId))], ['mod-a'], 'dependency steps are left out');
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0], /Dep is already installed \(Steam Workshop\)/);

  // ...and when it is NOT on the computer, it is installed as usual.
  fs.rmSync(w.workshop('777'), { recursive: true });
  w.addRelease('dep', 'v9', [asset('Dep.zip', mz, { digest: `sha256:${sha(mz)}` })]);
  const again = await buildInstallPlan(w.input('mod-a', 'manual'), w.deps, []);
  assert.deepEqual([...new Set(again.steps.map((s) => s.modId))], ['dep', 'mod-a']);
  assert.deepEqual(again.skipped, []);
});

test('{workshop} is only available for games that live in Steam', async () => {
  const plain = world(); // game folder is not under steamapps/common
  plain.manifests.dep = baseManifest({ id: 'dep', detect: [{ path: '{workshop}/777' }], methods: [{ id: 'm', label: 'M', steps: [{ type: 'note', text: 'x' }] }] });
  plain.manifests['mod-a'] = baseManifest({ dependencies: [{ id: 'dep' }], methods: [{ id: 'm', label: 'M', steps: [{ type: 'note', text: 'y' }] }] });
  const plan = await buildInstallPlan(plain.input('mod-a', 'm', { steamAppId: '123' }), plain.deps, []);
  assert.deepEqual(plan.skipped, [], 'nothing can be detected, so nothing is skipped');
});

test('uninstall follows the way the mod was installed: delete a wildcard match, or send Workshop users to Steam', async () => {
  const w = steamWorld();
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'manual', label: 'Manual', steps: [{ type: 'note', text: 'x' }] }, { id: 'workshop', label: 'Steam Workshop', steps: [{ type: 'note', text: 'x' }] }],
    detect: [{ method: 'workshop', path: '{workshop}/555' }, { method: 'manual', path: '{game}/Mods/mod-a-*.jar' }],
    uninstall: [
      { when: { method: 'manual' }, type: 'delete', path: '{game}/Mods/mod-a-*.jar' },
      { when: { method: 'workshop' }, type: 'open', url: 'steam://url/CommunityFilePage/555' },
      { type: 'note', text: 'always shown' },
    ],
  });
  const manifest = w.manifests['mod-a'];
  const input = { manifest, gameId: 'g', gameName: 'Game', gamePath: w.game, steamAppId: '123' };

  // Manual: two matching files go to backup, an unrelated jar stays.
  fs.writeFileSync(path.join(w.game, 'Mods', 'mod-a-1.0-fabric.jar'), 'a');
  fs.writeFileSync(path.join(w.game, 'Mods', 'mod-a-1.0-neoforge.jar'), 'b');
  fs.writeFileSync(path.join(w.game, 'Mods', 'other-mod.jar'), 'c');
  const plan = buildRemovePlan(input, w.deps);
  assert.equal(plan.steps.filter((s) => s.step.type === 'delete').length, 1);
  assert.equal(plan.steps[0].targets.length, 2);
  const res = await executeRemove(plan, w.deps);
  assert.equal(res.ok, true, res.message);
  assert.deepEqual(fs.readdirSync(path.join(w.game, 'Mods')), ['other-mod.jar']);
  assert.equal(w.opened.length, 0, 'the Steam page is for Workshop installs only');
  assert.ok(res.notes.includes('always shown'));

  // Workshop: nothing is deleted (Steam owns those files); the user is sent to Steam.
  fs.mkdirSync(w.workshop('555'), { recursive: true });
  const wsPlan = buildRemovePlan(input, w.deps);
  assert.deepEqual(wsPlan.steps.map((s) => s.step.type), ['open', 'note']);
  const wsRes = await executeRemove(wsPlan, w.deps);
  assert.equal(wsRes.ok, true);
  assert.deepEqual(w.opened, ['steam://url/CommunityFilePage/555']);
  assert.match(wsRes.message, /Nothing was moved/);
});

test('a delete pattern that is too broad is refused, so a bad manifest cannot wipe a mods folder', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.game, 'Mods', 'precious.jar'), 'x');
  for (const bad of ['{game}/Mods/*.jar', '{game}/Mods/*', '{game}/Mods/a*', '{game}/*/x.jar', '{game}']) {
    const manifest = baseManifest({ uninstall: [{ type: 'delete', path: bad }] });
    assert.throws(() => buildRemovePlan({ manifest, gameId: 'g', gameName: 'G', gamePath: w.game }, w.deps), /too broad|whole folder|only allowed in the last/, bad);
  }
  assert.equal(fs.existsSync(path.join(w.game, 'Mods', 'precious.jar')), true);
});

test('install locations cannot escape their folder; globs behave', () => {
  const roots = { game: path.join(os.tmpdir(), 'game') };
  assert.equal(expandInstallPath('{game}/Mods', roots), path.join(roots.game, 'Mods'));
  assert.throws(() => expandInstallPath('{game}/../x', roots), /outside/);
  assert.throws(() => expandInstallPath('{nope}/x', roots), /valid/);
  assert.throws(() => expandInstallPath('/etc/passwd', roots), /valid/);
  assert.ok(globToRegExp('*-fabric.jar').test('mod-2.0+x-fabric.jar'));
  assert.ok(!globToRegExp('mod.zip').test('modXzip'), 'dots are literal');
  assert.ok(globToRegExp('MOD.ZIP').test('mod.zip'), 'case-insensitive');
});

test('update status: by tag, by installer digest, and unknown when nothing can be compared', () => {
  const rel = (tag, assets) => ({ info: { modId: 'm', tag, version: tag, date: 'd', url: 'u' }, assets });
  const byTag = baseManifest({ updates: { strategy: 'release-tag' } });
  assert.equal(computeStatus({ tag: 'v1' }, byTag, rel('v1', [])).status, 'up-to-date');
  assert.equal(computeStatus({ tag: 'v1' }, byTag, rel('v2', [])).status, 'update-available');
  const byAsset = baseManifest({ updates: { strategy: 'asset-changed', asset: 'i.exe' } });
  const a = (digest, updatedAt) => [{ name: 'i.exe', size: 1, url: 'u', digest, updatedAt }];
  assert.equal(computeStatus({ assetHash: 'aa' }, byAsset, rel('v9', a('sha256:aa'))).status, 'up-to-date', 'new tag, same installer: no update');
  assert.equal(computeStatus({ assetHash: 'aa' }, byAsset, rel('v9', a('sha256:bb'))).status, 'update-available');
  assert.equal(computeStatus({ assetUpdatedAt: 't1' }, byAsset, rel('v9', a(undefined, 't1'))).status, 'up-to-date', 'falls back to timestamps');
  assert.equal(computeStatus({}, byAsset, rel('v9', a(undefined, 't1'))).status, 'unknown');
  assert.equal(computeStatus({ tag: 'v1' }, byTag, null).status, 'unknown');
  assert.equal(computeStatus({}, baseManifest({ updates: { strategy: 'external' } }), rel('v1', [])).status, 'unknown');
});

// ---------- json: changing a setting in a game's settings file ----------

/** A settings file in a fake AppData, the way Slay the Spire 2 keeps one per Steam account. */
function settingsFile(w, account, text) {
  const file = path.join(w.deps.env.appData, 'Game2', 'steam', account, 'settings.save');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
const switchOn = (extra = {}) => ({ type: 'json', file: '{appdata}/Game2/steam/*/settings.save', set: { 'mod_settings.mods_enabled': true }, ...extra });

test('json: switches a setting on in every account folder, keeps each file\'s layout, and saves a copy first', async () => {
  const w = world();
  const plain = '{\n  "a": 1,\n  "mod_settings": null,\n  "z": "x"\n}';
  const fancy = '\uFEFF{\r\n\t"volume": 0.5,\r\n\t"mod_settings": {\r\n\t\t"other": [1, 2]\r\n\t}\r\n}\r\n';
  const one = settingsFile(w, '111', plain);
  const two = settingsFile(w, '222', fancy);
  w.manifests['mod-a'] = baseManifest({ methods: [{ id: 'm', label: 'M', steps: [switchOn()] }] });

  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.match(plan.steps[0].text, /^Set mod_settings\.mods_enabled to true in /);
  assert.ok(plan.steps[0].text.includes(one) && plan.steps[0].text.includes(two), plan.steps[0].text);

  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.readFileSync(one, 'utf8'), '{\n  "a": 1,\n  "mod_settings": {\n    "mods_enabled": true\n  },\n  "z": "x"\n}', 'null became a group; order, indent and no final newline kept');
  assert.equal(
    fs.readFileSync(two, 'utf8'),
    '\uFEFF{\r\n\t"volume": 0.5,\r\n\t"mod_settings": {\r\n\t\t"other": [\r\n\t\t\t1,\r\n\t\t\t2\r\n\t\t],\r\n\t\t"mods_enabled": true\r\n\t}\r\n}\r\n',
    'byte order mark, tabs, CRLF and the final newline kept; the setting joins the existing group',
  );
  const backups = fs.readdirSync(w.deps.backupsDir).map((d) => fs.readFileSync(path.join(w.deps.backupsDir, d, 'settings.save'), 'utf8'));
  assert.deepEqual(backups.sort(), [plain, fancy].sort(), 'both originals were saved');
  assert.equal(res.notes.filter((n) => /settings\.save was changed/.test(n)).length, 2);
  assert.equal(fs.readdirSync(path.dirname(one)).length, 1, 'no temporary file left beside it');
});

test('json: a missing settings file stops the install before anything is downloaded, with the manifest\'s advice', async () => {
  const w = world();
  const zip = zipOf({ 'mods/Mod.dll': 'dll' });
  let fetched = 0;
  const realFetch = w.deps.fetch;
  w.deps.fetch = async (u) => (fetched++, realFetch(u));
  w.web.set('https://dl.test/Mod.zip', zip);
  w.addRelease('mod-a', 'v1.0.0', [asset('Mod.zip', zip, { digest: `sha256:${sha(zip)}` })]);
  w.manifests['mod-a'] = baseManifest({
    methods: [{ id: 'zip', label: 'Zip', steps: [{ type: 'download', asset: 'Mod.zip', githubDigest: true }, { type: 'extract', to: '{game}', merge: true }, switchOn({ missing: 'Start the game once, close it, then install again.' })] }],
  });
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'zip'), w.deps, []), /^Error: Start the game once, close it, then install again\.$/);
  delete w.manifests['mod-a'].methods[0].steps[2].missing;
  await assert.rejects(buildInstallPlan(w.input('mod-a', 'zip'), w.deps, []), /needs to change .*settings\.save, but that file was not found/);
  assert.equal(fetched, 0);
  assert.equal(fs.existsSync(path.join(w.game, 'mods', 'Mod.dll')), false, 'nothing was unpacked');

  // Once the game has made its file, the same install goes through, mod files and setting together.
  const file = settingsFile(w, '111', '{"mod_settings":null}');
  const plan = await buildInstallPlan(w.input('mod-a', 'zip'), w.deps, []);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.readFileSync(path.join(w.game, 'mods', 'Mod.dll'), 'utf8'), 'dll');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"mod_settings":{"mods_enabled":true}}', 'a one-line file stays on one line');
  assert.equal(res.records.length, 1);
});

test('json: a setting that is already there is left alone, without a backup', async () => {
  const w = world();
  const text = '{\n  "mod_settings": {\n    "mods_enabled": true\n  }\n}\n';
  const file = settingsFile(w, '111', text);
  w.manifests['mod-a'] = baseManifest({ methods: [{ id: 'm', label: 'M', steps: [switchOn()] }] });
  const plan = await buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  assert.equal(plan.steps[0].text, `Leave ${file} as it is: mod_settings.mods_enabled is already true`);
  const res = await executeInstall(plan, new Set(), w.deps, () => {});
  assert.equal(res.ok, true, res.message);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.existsSync(w.deps.backupsDir), false);
});

test('json: files it cannot rewrite exactly, and unsafe paths or names, are refused before anything changes', async () => {
  const w = world();
  const plan = (step) => {
    w.manifests['mod-a'] = baseManifest({ methods: [{ id: 'm', label: 'M', steps: [step] }] });
    return buildInstallPlan(w.input('mod-a', 'm'), w.deps, []);
  };
  const cases = [
    ['{"steam_id": 76561198390472806, "mod_settings": null}', /numbers too large/],
    ['{"mod_settings": "off"}', /not a group of settings/],
    ['["a list, not settings"]', /does not hold settings/],
    ['{"mod_settings": null,}', /could not be read as JSON/],
  ];
  for (const [text, why] of cases) {
    const file = settingsFile(w, '111', text);
    await assert.rejects(plan(switchOn()), why, text);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'left exactly as it was');
  }
  settingsFile(w, '111', '{}');
  await assert.rejects(plan(switchOn({ file: '{appdata}/*/steam/111/settings.save' })), /first folder cannot use wildcards/);
  await assert.rejects(plan(switchOn({ file: '{appdata}/Game2/steam/111/*.save' })), /file name cannot use wildcards/);
  await assert.rejects(plan(switchOn({ file: '{appdata}/Game2/../Game2/steam/111/settings.save' })), /contains "\.\."/);
  await assert.rejects(plan(switchOn({ set: { '__proto__.polluted': true } })), /not a setting name/);
  await assert.rejects(plan(switchOn({ set: { 'constructor.prototype.polluted': true } })), /not a setting name/);
  assert.equal({}.polluted, undefined, 'nothing reached JavaScript\'s own objects');
  assert.equal(fs.existsSync(w.deps.backupsDir), false);
});
