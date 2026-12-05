'use strict';
// Which files the worktrees of a big repository (a Unity project with gigabytes of art) leave
// out. Checking out every file of such a repo for every card is slow and takes gigabytes, and
// helpers only work on code and data. So: everything is checked out EXCEPT heavy asset types
// (images, models, audio, video, archives, binaries, Unity scenes / prefabs / materials) and
// files over a size limit. A data file of any other type (.def, .tbl, .csv, ...) stays in, so a
// project's own tests and build find what they read.

const GROUPS = {
  images: 'png jpg jpeg tga psd psb tif tiff bmp gif exr hdr dds ktx ktx2 webp ico iff pict heic',
  models: 'fbx obj blend blend1 max ma mb 3ds dae glb gltf abc usd usda usdc usdz c4d skp ply stl',
  audio: 'wav mp3 ogg aif aiff flac m4a wma bank',
  video: 'mp4 mov avi webm mkv wmv m4v',
  fonts: 'ttf otf woff woff2',
  archives: 'zip 7z rar gz tgz tar bz2 xz unitypackage pak',
  binaries: 'dll exe so dylib a lib pdb bin jar class o apk aab ipa pyc',
  'Unity scenes, prefabs and assets':
    'unity prefab asset mat anim controller overridecontroller physicmaterial physicsmaterial2d mask playable signal lighting terrainlayer spriteatlas spriteatlasv2 cubemap flare guiskin fontsettings brush rendertexture mixer preset shadervariants giparams unity3d assetbundle',
  'Substance files': 'sbsar sbs spp',
};
const HEAVY = new Map();
for (const [group, list] of Object.entries(GROUPS)) for (const ext of list.split(' ')) HEAVY.set(ext, group);

// Code and text: kept at any size.
const TEXT = new Set(
  'md txt json xml yml yaml toml ini cfg csv tsv cs asmdef asmref rsp shader hlsl cginc compute uss uxml tss js mjs cjs ts tsx jsx py sh ps1 bat cmd c h cpp hpp cc go rs java kt csproj sln props targets html css scss lua sql gradle'.split(' '),
);

// Small and needed to build a Unity project, even though their files are .asset.
const ALWAYS = ['/ProjectSettings/', '/Packages/'];
// git decides a file by the last pattern that matches the file itself, before looking at its
// folders: a folder is re-included with "<folder>/**" so it wins over "!*.asset".
const deep = (dir) => `${dir.replace(/\/$/, '')}/**`;

const extOf = (p) => {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
};
// a literal path as a sparse-checkout (gitignore) pattern
const literal = (p) => `/${p.replace(/[*?[\]\\]/g, (c) => `\\${c}`)}`;

/**
 * entries: [{ path, size }] of the tracked tree. Returns { patterns, left: { files, bytes, groups,
 * big }, note }: patterns for `git sparse-checkout set --no-cone`, and one line that says what is
 * left out (for the helper's prompt and the lead).
 */
function plan(entries, { bigFileMB = 2, bulkTypeMB = 50 } = {}) {
  const limit = bigFileMB * 1e6;
  const exts = new Set(); // exact-case extensions to exclude (patterns are case-sensitive)
  const big = [];
  const groups = {};
  let files = 0;
  let bytes = 0;
  const assetExt = (p) => {
    const ext = extOf(p);
    return ext.toLowerCase() === 'meta' ? extOf(p.slice(0, -5)) : ext; // X.png.meta goes with X.png
  };
  // A type the lists do not know, whose files add up to more than bulkTypeMB, is a project's own
  // asset format (thousands of small meshes): left out like the known ones, and named in the note.
  const unknown = {};
  for (const e of entries) {
    const x = extOf(e.path).toLowerCase();
    if (x && !HEAVY.has(x) && !TEXT.has(x) && x !== 'meta') unknown[x] = (unknown[x] || 0) + e.size;
  }
  const bulky = new Set(Object.keys(unknown).filter((x) => unknown[x] > bulkTypeMB * 1e6));
  const groupOf = (ext) => HEAVY.get(ext) || (bulky.has(ext) ? `.${ext} files (${Math.round(unknown[ext] / 1e6)} MB)` : null);
  for (const e of entries) {
    if (ALWAYS.some((a) => `/${e.path}`.startsWith(a))) continue;
    const ext = assetExt(e.path);
    const g = groupOf(ext.toLowerCase());
    if (g) {
      exts.add(ext);
      files += 1;
      bytes += e.size;
      groups[g] = (groups[g] || 0) + 1;
    } else if (e.size > limit && !TEXT.has(extOf(e.path).toLowerCase())) {
      big.push(e.path);
      files += 1;
      bytes += e.size;
    }
  }
  const patterns = ['/*'];
  for (const ext of [...exts].sort()) patterns.push(`!*.${ext}`, `!*.${ext}.meta`);
  for (const p of big.slice(0, 5000)) patterns.push(`!${literal(p)}`);
  patterns.push(...ALWAYS.map(deep));

  const parts = Object.entries(groups)
    .sort((a, b) => b[1] - a[1])
    .map(([g, n]) => `${n} ${g}`);
  if (big.length) parts.push(`${big.length} other file(s) over ${bigFileMB} MB`);
  const shown = [...new Set([...exts].map((x) => `.${x.toLowerCase()}`))].slice(0, 14);
  const note = files
    ? `This is a partial checkout of a big repository: ${files} of ${entries.length} tracked files are left out (${parts.join(', ')}${shown.length ? `; types ${shown.join(' ')}` : ''}). Every other file, data files of any type included, is checked out.`
    : '';
  return { patterns, left: { files, bytes, groups, big: big.length }, note };
}

/**
 * The lead's `include` list (repo-relative paths or globs) as sparse patterns: a path is anchored
 * at the repo root, a bare glob like "*.def" matches at any depth. Nothing outside the repo.
 */
function includePatterns(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, 200)) {
    let s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!s || s.startsWith('!') || s.split('/').includes('..') || /^[a-z]:/i.test(s)) continue;
    if (!s.startsWith('/') && (s.includes('/') || !/[*?[]/.test(s))) s = `/${s}`;
    // a plain path may be a file or a folder: cover both
    out.push(s);
    if (!/[*?[]/.test(s)) out.push(deep(s));
  }
  return out;
}

module.exports = { plan, includePatterns, HEAVY, extOf };
